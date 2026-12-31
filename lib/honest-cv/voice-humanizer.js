'use strict';

/**
 * JobHunt Crew — CV Voice Humanizer & Fail-Closed Rewrite Gate
 *
 * Clean-room implementation tailored for resumes and cover letters (not blog prose):
 * - Detects 27 English and 14 Arabic AI-writing patterns with domain exemptions.
 * - Keeps verb simplifications strictly as suggestions (never auto-mutated).
 * - Applies only whitespace/punctuation micro-cleanup automatically.
 * - Enforces all-or-nothing, fail-closed invariance verification across metrics,
 *   units, rates, qualifiers, dates, claim tags, temporal bindings, polarity,
 *   negation/attempt scope, assist qualifiers, hierarchy/reporting/fraction guards,
 *   and verb-agnostic ungrounded additions.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 *
 * @module lib/honest-cv/voice-humanizer
 */

const { ClaimVerifier, normalizeArabicForComparison, splitSentences } = require('./verify-claims');
const { hasConfirmMarker, claimHasConfirmMarker } = require('./dossier');

// ============================================================================
// 1. TECHNICAL / FINANCE EXEMPTIONS (never flag legitimate domain phrases)
// ============================================================================

const TECHNICAL_EXEMPTIONS = [
  'leveraged buyout',
  'leveraged buyouts',
  'leveraged finance',
  'leveraged loan',
  'leveraged loans',
  'leveraged recap',
  'leveraged recapitalization',
  'leveraged etf',
  'leveraged etfs',
  'serverless',
  'data pipeline',
  'ci/cd pipeline',
  'deployment pipeline',
  'build pipeline',
  'etl pipeline',
  'ml pipeline',
  'pipeline',
  'dynamic programming',
  'dynamic pricing',
  'dynamic routing',
  'dynamic allocation',
  'dynamic linking',
  'dynamic analysis',
  'robust regression',
  'robust optimization',
  'scalable vector',
  'seamless steel',
  'seamless pipe',
  // EN-05 domain exemptions: infrastructure & technical terms
  'dedicated server',
  'dedicated servers',
  'dedicated gpu',
  'dedicated gpus',
  'dedicated cluster',
  'dedicated clusters',
  'dedicated team',
  'dedicated teams',
  'dedicated line',
  'dedicated lines',
  'dedicated hardware',
  'dedicated database',
  'dedicated databases',
  'dedicated instance',
  'dedicated instances',
  'dynamic dns',
  'dynamic ip',
  'dynamic ips'
];

// Explicit verb-swap pairs permitted ONLY when the matching source verb is in `before`.
const SUGGESTION_SWAP_PAIRS = Object.freeze({
  spearheaded: ['led'],
  utilized: ['used'],
  leveraged: ['used'],
  orchestrated: ['coordinated'],
  championed: ['backed'],
  pioneered: ['introduced'],
  endeavored: ['tried'],
  operationalized: ['put', 'into', 'production'],
  synergized: ['combined'],
  facilitated: ['ran']
});

// ============================================================================
// 2. SUGGESTION-ONLY VERB SIMPLIFICATIONS (NEVER AUTO-APPLIED)
// ============================================================================

const SUGGESTED_VERB_SWAPS = [
  { match: 'spearheaded', suggest: 'led', note: 'Prefer a plain verb; suggestion only.' },
  { match: 'utilized', suggest: 'used', note: 'Plain verb conveys identical meaning; suggestion only.' },
  { match: 'leveraged', suggest: 'used', note: 'Plain verb avoids cliché unless used in finance; suggestion only.' },
  { match: 'orchestrated', suggest: 'coordinated', note: 'Simpler verb reads more naturally; suggestion only.' },
  { match: 'championed', suggest: 'backed', note: 'Plain verb reduces hype; suggestion only.' },
  { match: 'pioneered', suggest: 'introduced', note: 'Reserve only for verified firsts; suggestion only.' },
  { match: 'endeavored', suggest: 'tried', note: 'Plain verb is clearer; suggestion only.' },
  { match: 'operationalized', suggest: 'put into production', note: 'Concrete phrasing reads better; suggestion only.' },
  { match: 'synergized', suggest: 'combined', note: 'Avoid corporate filler; suggestion only.' },
  { match: 'facilitated', suggest: 'ran', note: 'Use a direct action verb; suggestion only.' }
];

// ============================================================================
// 3. PATTERN CATALOGS (27 ENGLISH + 14 ARABIC)
// ============================================================================

const ENGLISH_VOICE_PATTERNS = [
  { id: 'EN-01', category: 'inflation', suggestionOnly: false, regex: /\b(?:pivotal|paramount|groundbreaking|game-changing|transformative)\b/gi, label: 'Inflated significance word' },
  { id: 'EN-02', category: 'verb-swap', suggestionOnly: true, regex: /\b(?:spearheaded|orchestrated|championed|pioneered)\b/gi, label: 'Prestige verb (suggestion only)' },
  { id: 'EN-03', category: 'verb-swap', suggestionOnly: true, regex: /\b(?:utilized|leveraged|synergized|operationalized)\b/gi, label: 'Cliché verb (suggestion only)' },
  { id: 'EN-04', category: 'filler', suggestionOnly: false, regex: /\b(?:results-driven|impact-driven|value-driven|data-driven\s+professional)\b/gi, label: 'Vague results label' },
  { id: 'EN-05', category: 'self-praise', suggestionOnly: false, regex: /\b(?:seasoned|visionary|dynamic|passionate|dedicated|motivated|detail-oriented|self-starter|go-getter)\b/gi, label: 'Self-congratulatory adjective' },
  { id: 'EN-06', category: 'cliche', suggestionOnly: false, regex: /\b(?:proven\s+track\s+record|proven\s+ability|extensive\s+experience|solid\s+background|strong\s+foundation)\b/gi, label: 'Generic track-record claim' },
  { id: 'EN-07', category: 'cliche', suggestionOnly: false, regex: /\b(?:team\s+player|collaborative\s+mindset|cross-functional\s+synergy)\b/gi, label: 'Hollow teamwork cliché' },
  { id: 'EN-08', category: 'opener', suggestionOnly: false, regex: /\bin\s+(?:today'?s\s+fast-paced|today'?s\s+competitive|the\s+ever-evolving|an\s+increasingly)\b/gi, label: 'Throat-clearing opener' },
  { id: 'EN-09', category: 'syntax', suggestionOnly: false, regex: /\b(?:not\s+just\s+[^.,;]{1,40},\s+but\b|not\s+only\s+[^.,;]{1,40},\s+but\s+also\b|more\s+than\s+just\b)/gi, label: 'Synthetic contrast framing' },
  { id: 'EN-10', category: 'hedging', suggestionOnly: false, regex: /\b(?:strive\s+to|aim\s+to|seek\s+to|aspire\s+to|hope\s+to|looking\s+to\s+(?:leverage|utilize|contribute))\b/gi, label: 'Soft hedging stack' },
  { id: 'EN-11', category: 'bloat', suggestionOnly: false, regex: /\b(?:a\s+myriad\s+of|a\s+plethora\s+of|a\s+wide\s+array\s+of|a\s+wide\s+range\s+of|a\s+tapestry\s+of|plethora)\b/gi, label: 'Abstract quantity bloat' },
  { id: 'EN-12', category: 'buzzword', suggestionOnly: false, regex: /\b(?:holistic|synergy|synergistic|paradigm\s+shift|best-in-class|world-class|cutting-edge|next-generation|state-of-the-art|turnkey)\b/gi, label: 'Hollow buzzword' },
  { id: 'EN-13', category: 'ai-lexicon', suggestionOnly: false, regex: /\b(?:delve\s+into|delving|fostering|underscoring|showcasing|testament\s+to|embark\s+on)\b/gi, label: 'Overused synthetic connector' },
  { id: 'EN-14', category: 'tail-clause', suggestionOnly: false, regex: /\b(?:thereby\s+ensuring|thus\s+enabling|resulting\s+in\s+seamless|ensuring\s+seamless|driving\s+excellence)\b/gi, label: 'Tacked-on participial filler' },
  { id: 'EN-15', category: 'passive', suggestionOnly: false, regex: /\b(?:was\s+responsible\s+for|responsible\s+for|tasked\s+with|duties\s+included|was\s+involved\s+in)\b/gi, label: 'Passive duty phrasing' },
  { id: 'EN-16', category: 'superlative', suggestionOnly: false, regex: /\b(?:unparalleled|unmatched|exceptional|extraordinary|remarkable|stellar)\b/gi, label: 'Unsupported superlative' },
  { id: 'EN-17', category: 'idiom', suggestionOnly: false, regex: /\b(?:move\s+the\s+needle|think\s+outside\s+the\s+box|wear\s+many\s+hats|hit\s+the\s+ground\s+running|deep\s+dive|north\s+star|low-hanging\s+fruit)\b/gi, label: 'Corporate metaphor fluff' },
  { id: 'EN-18', category: 'boilerplate', suggestionOnly: false, regex: /\b(?:seeking\s+a\s+challenging\s+role|eager\s+to\s+contribute|looking\s+forward\s+to\s+making\s+an\s+impact|thrilled\s+to(?:\s+leverage)?)\b/gi, label: 'Boilerplate closing line' },
  { id: 'EN-19', category: 'padding', suggestionOnly: false, regex: /\b(?:innovative|scalable|robust|strategic|analytical|dynamic|reliable|seamless|comprehensive),\s+(?:innovative|scalable|robust|strategic|analytical|dynamic|reliable|seamless|comprehensive),?\s+and\s+(?:innovative|scalable|robust|strategic|analytical|dynamic|reliable|seamless|comprehensive)\b/gi, label: 'Three-adjective padding' },
  { id: 'EN-20', category: 'adverb', suggestionOnly: false, regex: /\b(?:seamlessly|effortlessly|meticulously|tirelessly|relentlessly)\b/gi, label: 'Hollow intensifier adverb' },
  { id: 'EN-21', category: 'vagueness', suggestionOnly: false, regex: /\b(?:various|numerous|countless)\s+(?:projects|initiatives|stakeholders|teams|systems|clients)\b/gi, label: 'Vague quantifier without count' },
  { id: 'EN-22', category: 'hyperbole', suggestionOnly: false, regex: /\b(?:revolutionized|disrupted|reimagined)\b/gi, label: 'Hyperbolic action verb' },
  { id: 'EN-23', category: 'overclaim', suggestionOnly: false, regex: /\b(?:single-handedly|go-to\s+person|jack\s+of\s+all\s+trades)\b/gi, label: 'Overstated ownership filler' },
  { id: 'EN-24', category: 'summary-cliche', suggestionOnly: false, regex: /\b(?:accomplished\s+professional|highly\s+motivated\s+professional|experienced\s+leader\s+with\s+a\s+passion)\b/gi, label: 'Template summary opener' },
  { id: 'EN-25', category: 'alignment-filler', suggestionOnly: false, regex: /\b(?:aligning\s+with\s+organizational\s+goals|driving\s+business\s+value|adding\s+value\s+across)\b/gi, label: 'Generic value-alignment filler' },
  { id: 'EN-26', category: 'rhythm', suggestionOnly: false, regex: /^[ \t]*[-•*]?[ \t]*[^.,\n]+,[ \t]+[^.,\n]+,[ \t]+and[ \t]+[^.\n]+(?:\.|$)/gim, label: 'Formulaic list-of-three cadence', minHits: 3 },
  { id: 'EN-27', category: 'punctuation', suggestionOnly: false, regex: /[A-Za-z]\s+—\s+[a-z]/g, label: 'Mid-clause em-dash prose habit (date ranges preserved)' }
];

const ARABIC_VOICE_PATTERNS = [
  { id: 'AR-01', category: 'opener', suggestionOnly: false, regex: /في\s+عالم\s+اليوم/g, label: 'Arabic cliché opener (في عالم اليوم)' },
  { id: 'AR-02', category: 'opener', suggestionOnly: false, regex: /في\s+عصرنا\s+الحالي/g, label: 'Arabic cliché opener (في عصرنا الحالي)' },
  { id: 'AR-03', category: 'calque', suggestionOnly: false, regex: /(?:يلعب|تلعب)\s+دور(?:اً|ًا|ا)\s+محوري(?:اً|ًا|ا)/g, label: 'Arabic AI calque (يلعب دورًا محوريًا)' },
  { id: 'AR-04', category: 'syntax', suggestionOnly: false, regex: /لا\s+(?:يقتصر|تقتصر)\s+على/g, label: 'Arabic contrast calque (لا يقتصر على)' },
  { id: 'AR-05', category: 'bloat', suggestionOnly: false, regex: /مجموعة\s+واسعة\s+من/g, label: 'Arabic vague quantifier (مجموعة واسعة من)' },
  { id: 'AR-06', category: 'self-praise', suggestionOnly: false, regex: /شغف\s+بالتميز/g, label: 'Arabic self-praise cliché (شغف بالتميز)' },
  { id: 'AR-07', category: 'cliche', suggestionOnly: false, regex: /سجل\s+حافل/g, label: 'Arabic generic track-record claim (سجل حافل)' },
  { id: 'AR-08', category: 'cliche', suggestionOnly: false, regex: /خبرة\s+واسعة/g, label: 'Arabic unquantified experience claim (خبرة واسعة)' },
  { id: 'AR-09', category: 'cliche', suggestionOnly: false, regex: /مهارات\s+قوية/g, label: 'Arabic vague skills claim (مهارات قوية)' },
  { id: 'AR-10', category: 'cliche', suggestionOnly: false, regex: /العمل\s+بجد/g, label: 'Arabic filler phrase (العمل بجد)' },
  { id: 'AR-11', category: 'cliche', suggestionOnly: false, regex: /تحت\s+الضغط/g, label: 'Arabic cliché phrase (تحت الضغط)' },
  { id: 'AR-12', category: 'idiom', suggestionOnly: false, regex: /التفكير\s+خارج\s+الصندوق/g, label: 'Arabic calqued idiom (التفكير خارج الصندوق)' },
  { id: 'AR-13', category: 'boilerplate', suggestionOnly: false, regex: /الاستفادة\s+من\s+خبراتي/g, label: 'Arabic boilerplate objective (الاستفادة من خبراتي)' },
  { id: 'AR-14', category: 'boilerplate', suggestionOnly: false, regex: /(?:أسعى|اسعى)\s+(?:إلى|الى)\s+الانضمام|(?:أسعى|اسعى)\s+للانضمام/g, label: 'Arabic boilerplate closing (أسعى إلى الانضمام)' }
];

// ============================================================================
// 4. HELPERS FOR INVARIANCE VERIFICATION
// ============================================================================

// Covers all Unicode format controls (including U+061C ALM & U+E0000..U+E007F Tag chars) plus fillers.
const ZERO_WIDTH_BIDI_RE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u3164\uFFA0]|[\uDB40][\uDC00-\uDC7F]/gu;

function stripInvisibles(str) {
  return String(str || '').replace(ZERO_WIDTH_BIDI_RE, '');
}

function stripArabicDiacritics(str) {
  return String(str || '').replace(/[\u064B-\u065F\u0670\u0640]/g, '');
}

function normalizeArabicForNegation(str) {
  return stripArabicDiacritics(stripInvisibles(str));
}

function stripArabicClitics(word) {
  if (!word || !/[\u0621-\u064A]/.test(word)) return word;
  if (/^[وف]لل/.test(word) && word.length >= 5) return word.slice(3);
  if (word.startsWith('لل') && word.length >= 4) return word.slice(2);
  if (/^[وفبكل]ال/.test(word) && word.length >= 5) return word.slice(3);
  if (word.startsWith('ال') && word.length >= 4) return word.slice(2);
  if (/^[وفبكل]/.test(word) && word.length >= 4) return word.slice(1);
  return word;
}

function isBlankOrInvisible(str) {
  if (typeof str !== 'string') return true;
  return stripInvisibles(str).trim().length === 0;
}

function multisetEquals(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

function extractClaimTags(text) {
  const tags = [];
  const clean = stripInvisibles(text);
  for (const m of clean.matchAll(/\[(?:\s*CONFIRM\b[^\]\n]{0,80}|[A-Za-z][A-Za-z0-9_-]*-\d[A-Za-z0-9_-]*)\]/gi)) {
    tags.push(m[0].toUpperCase());
  }
  return tags;
}

function extractNormalizedDates(text) {
  const clean = normalizeArabicForComparison(stripInvisibles(text));
  const dates = [];
  // Month + year
  for (const m of clean.matchAll(/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{4}\b/gi)) {
    dates.push(m[0].toLowerCase().replace(/\s+/g, ' '));
  }
  // ISO dates
  for (const m of clean.matchAll(/\b\d{4}-\d{1,2}-\d{1,2}\b/g)) {
    dates.push(m[0]);
  }
  // Quarters + year
  for (const m of clean.matchAll(/\bQ[1-4]\s*\d{4}\b/gi)) {
    dates.push(m[0].toUpperCase().replace(/\s+/g, ''));
  }
  // Standalone 4-digit years
  for (const m of clean.matchAll(/\b(?:19|20)\d{2}\b/g)) {
    dates.push(m[0]);
  }
  // Year ranges (preserve present/current)
  if (/\b(?:present|current)\b/i.test(clean)) dates.push('__present__');
  if (/حتى\s+الآن|حالياً|حاليا/.test(stripInvisibles(text))) dates.push('__present__');
  return dates;
}

function extractCanonicalMetrics(text) {
  const clean = normalizeArabicForComparison(stripInvisibles(text));
  const out = [];
  // Currency-prefixed amounts, percentages, numbers with scale/unit suffixes.
  // Lookbehind prevents O(N^2) retries inside long digit runs.
  const re = /(?:(\$|USD|SAR|AED|EUR|GBP|£|€)[ \t]*)?(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)[ \t]*(%|x\b|ms\b|s\b|sec(?:onds?)?\b|min(?:utes?)?\b|hr(?:s)?\b|hours?\b|days?\b|weeks?\b|months?\b|years?\b|rps\b|qps\b|kb\b|mb\b|gb\b|tb\b|pb\b|[kmb]\b)?/gi;
  for (const m of clean.matchAll(re)) {
    const num = m[2].replace(/,/g, '');
    const curr = (m[1] || '').toUpperCase().replace('$', 'USD').replace('£', 'GBP').replace('€', 'EUR');
    const unit = (m[3] || '').toLowerCase()
      .replace(/^milliseconds?$/, 'ms')
      .replace(/^seconds?$/, 's')
      .replace(/^sec$/, 's')
      .replace(/^minutes?$/, 'min')
      .replace(/^hours?$/, 'hr')
      .replace(/^hrs$/, 'hr');
    out.push(`${curr}:${num}:${unit}`);
  }
  return out;
}

const RATE_UNIT_GROUPS = [
  { key: 'per_second', re: /\b(?:per\s+second|\/\s*sec(?:ond)?|\/\s*s\b|a\s+second|rps\b|qps\b)|(?:في\s+الثانية|بالثانية|لكل\s+ثانية)/gi },
  { key: 'per_minute', re: /\b(?:per\s+minute|\/\s*min(?:ute)?|a\s+minute|rpm\b)|(?:في\s+الدقيقة|بالدقيقة|لكل\s+دقيقة)/gi },
  { key: 'per_hour', re: /\b(?:per\s+hour|\/\s*hr|\/\s*hour|an\s+hour|hourly)|(?:في\s+الساعة|بالساعة|لكل\s+ساعة)/gi },
  { key: 'per_day', re: /\b(?:per\s+day|\/\s*day|a\s+day|daily)|(?:يومياً|يوميا|في\s+اليوم|لكل\s+يوم)/gi },
  { key: 'per_week', re: /\b(?:per\s+week|\/\s*week|a\s+week|weekly)|(?:أسبوعياً|اسبوعيا|في\s+الأسبوع|لكل\s+أسبوع)/gi },
  { key: 'per_month', re: /\b(?:per\s+month|\/\s*month|a\s+month|monthly)|(?:شهرياً|شهريا|في\s+الشهر|لكل\s+شهر)/gi },
  { key: 'per_year', re: /\b(?:per\s+year|\/\s*year|a\s+year|annually|annual|yearly)|(?:سنوياً|سنويا|في\s+السنة|لكل\s+سنة|في\s+العام)/gi }
];

function extractRateUnits(text) {
  const clean = stripInvisibles(text);
  const found = [];
  for (const g of RATE_UNIT_GROUPS) {
    const matches = clean.match(g.re);
    if (matches) {
      for (let i = 0; i < matches.length; i++) found.push(g.key);
    }
  }
  return found;
}

const QUALIFIER_GROUPS = [
  { key: 'approx', re: /~(?=[ \t]*[\d$£€])|\b(?:nearly|almost|about|approximately|approx\.?|around|roughly|estimated|est\.?|projected|tentative|close\s+to)\b|(?:تقريباً|تقريبا|تقريبياً|تقريبيا|تقديراً|تقديرا|متوقع|نحو|حوالي|قرابة)/gi },
  { key: 'partial', re: /\b(?:partially|partly|in\s+part|pursuing|in\s+progress|pending|ongoing|draft|preliminary)\b|(?:جزئياً|جزئيا|قيد\s+التنفيذ|مسودة|مبدئي)/gi },
  { key: 'upper_bound', re: /(?:<=|≤|<(?=[ \t]*[\d$£€]))|\b(?:at\s+most|up\s+to|no\s+more\s+than|maximum|max\b|fewer\s+than|less\s+than|under|below)\b|(?:على\s+الأكثر|على\s+الاكثر|ما\s+لا\s+يزيد\s+عن|أقل\s+من|اقل\s+من|بحد\s+أقصى|دون\s+\d)/gi },
  { key: 'lower_bound', re: /(?:>=|≥|>(?=[ \t]*[\d$£€]))|\b(?:at\s+least|no\s+less\s+than|minimum|min\b|more\s+than|over|above|exceeding|beyond)\b|(?:على\s+الأقل|على\s+الاقل|ما\s+لا\s+يقل\s+عن|أكثر\s+من|اكثر\s+من|بحد\s+أدنى|يتجاوز)/gi },
  { key: 'restrictive', re: /\b(?:only|just|merely|solely)\b|(?:فقط|وحده|مجرد)/gi }
];

function extractQualifiers(text) {
  const clean = stripInvisibles(text);
  const found = [];
  for (const g of QUALIFIER_GROUPS) {
    const matches = clean.match(g.re);
    if (matches) {
      for (let i = 0; i < matches.length; i++) found.push(g.key);
    }
  }
  return found;
}

const MONTH_OR_QUARTER_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|q[1-4]|يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)\b/gi;

function extractTemporalMetricBindings(text) {
  const clean = normalizeArabicForComparison(stripInvisibles(text));
  const bindings = new Map();
  const clauses = splitVoiceClauses(clean);
  const monthCanon = (tok) => {
    const t = tok.toLowerCase();
    const map = {
      january: 'jan', february: 'feb', march: 'mar', april: 'apr', june: 'jun',
      july: 'jul', august: 'aug', sept: 'sep', september: 'sep', october: 'oct',
      november: 'nov', december: 'dec',
      'يناير': 'jan', 'فبراير': 'feb', 'مارس': 'mar', 'أبريل': 'apr', 'ابريل': 'apr',
      'مايو': 'may', 'يونيو': 'jun', 'يوليو': 'jul', 'أغسطس': 'aug', 'اغسطس': 'aug',
      'سبتمبر': 'sep', 'أكتوبر': 'oct', 'اكتوبر': 'oct', 'نوفمبر': 'nov', 'ديسمبر': 'dec'
    };
    return map[t] || t;
  };
  for (const cl of clauses) {
    const anchors = [...cl.matchAll(MONTH_OR_QUARTER_RE)].map(m => monthCanon(m[1]));
    const years = [...cl.matchAll(/\b(?:19|20)\d{2}\b/g)].map(m => m[0]);
    const allAnchors = [...anchors, ...years];
    if (allAnchors.length === 0) continue;
    const metrics = [...cl.matchAll(/(?<![\d.,])(\d+(?:,\d{3})*(?:\.\d+)?)[ \t]*(%|\$|ms\b|s\b|rps\b|k\b|m\b|b\b)?/gi)]
      .filter(m => !/^(19|20)\d{2}$/.test(m[1]))
      .map(m => `${m[1].replace(/,/g, '')}${(m[2] || '').toLowerCase()}`);
    if (metrics.length === 0) continue;

    // Pair single anchor with clause metrics, or nearest anchor per metric in multi-anchor clauses
    if (allAnchors.length === 1) {
      const a = allAnchors[0];
      if (!bindings.has(a)) bindings.set(a, new Set());
      for (const mv of metrics) bindings.get(a).add(mv);
    } else {
      const anchorPos = [];
      for (const m of cl.matchAll(MONTH_OR_QUARTER_RE)) {
        anchorPos.push({ key: monthCanon(m[1]), idx: m.index });
      }
      for (const m of cl.matchAll(/\b(?:19|20)\d{2}\b/g)) {
        anchorPos.push({ key: m[0], idx: m.index });
      }
      for (const mm of cl.matchAll(/(?<![\d.,])(\d+(?:,\d{3})*(?:\.\d+)?)[ \t]*(%|\$|ms\b|s\b|rps\b|k\b|m\b|b\b)?/gi)) {
        if (/^(19|20)\d{2}$/.test(mm[1])) continue;
        const mv = `${mm[1].replace(/,/g, '')}${(mm[2] || '').toLowerCase()}`;
        let best = anchorPos[0];
        let bestDist = Infinity;
        for (const ap of anchorPos) {
          const dist = Math.abs(ap.idx - mm.index);
          if (dist < bestDist) { bestDist = dist; best = ap; }
        }
        if (best) {
          if (!bindings.has(best.key)) bindings.set(best.key, new Set());
          bindings.get(best.key).add(mv);
        }
      }
    }
  }
  return bindings;
}

function splitVoiceClauses(text) {
  const clean = stripInvisibles(text);
  const lines = clean.split(/\r?\n/);
  const clauses = [];
  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    const sentences = splitSentences(trimmedLine);
    for (const s of sentences) {
      // Split on semicolons, em-dash, and contrast/list conjunctions (lookbehind keeps horizontal whitespace scans O(N))
      const parts = s.split(/;|—|,[ \t]+(?:but|however|while|although|whereas|yet|and)[ \t]+|(?<![ \t])[ \t]+(?:and|but|however|while|although|whereas|yet|ولكن|لكن|بينما)[ \t]+/i);
      for (const p of parts) {
        const trimmed = p.trim();
        if (trimmed) clauses.push(trimmed);
      }
    }
  }
  return clauses.length > 0 ? clauses : (clean.trim() ? [clean.trim()] : []);
}

function splitNegationSegments(text) {
  const clean = stripInvisibles(text);
  const segs = [];
  for (const line of clean.split(/\r?\n/)) {
    for (const s of splitSentences(line)) {
      const parts = s.split(/;|—|,|\b(?:and|but|while|however|whereas|although|yet)\b|(?:ولكن|لكن|بينما)/i);
      for (const p of parts) {
        const t = p.trim();
        if (t) segs.push(t);
      }
    }
  }
  return segs;
}

const DIRECTION_UP_RE = /\b(?:increased|grew|raised|boosted|expanded|doubled|tripled|rose|accelerated|worsened|spiked|jumped|surged|elevated|higher|gained|up(?!\s+to\b))\b|(?:زاد|زادت|ارتفع|ارتفعت|رفع|رفعت|ضاعف|ضاعفت|أعلى|اعلى|نمو)/i;
const DIRECTION_DOWN_RE = /\b(?:decreased|reduced|cut|lowered|dropped|shrunk|halved|fell|eliminated|minimized|declined|slashed|shrank|lessened|lower|lost|down)\b|(?:خفض|خفضت|قلل|قللت|انخفض|انخفضت|تراجع|تراجعت|قلّ|أقل|اقل)/i;

const NEGATION_SCOPE_RE = /(?:^|[\s,;:(\[])(?:did\s+not|didn't|do\s+not|don't|does\s+not|doesn't|never|not|no|without|neither|nor|failed\s+to|could\s+not|couldn't|unable\s+to|was\s+not|wasn't|were\s+not|weren't|has\s+not|hasn't|have\s+not|haven't|had\s+not|hadn't|won't|will\s+not|cannot|can't|lack|lacked|lacking|avoided|prevented|missed)\b|(?:^|[\s،,;:(\[])[وف]?(?:لم|لا|لن|ليس|ليست|لست|لسنا|ليسوا|غير|بدون|دون|عدم|تعذر|فشل|فشلت|أخفق|أخفقت|اخفق|ما\s+(?!لا\s+(?:يزيد|يقل)|يلي(?=$|[\s،,.])|بين(?=$|[\s،,.])|قبل(?=$|[\s،,.])|بعد(?=$|[\s،,.])|يزال(?=$|[\s،,.])|تزال(?=$|[\s،,.])|دام(?=$|[\s،,.])|عدا(?=$|[\s،,.])|إن(?=$|[\s،,.])|ان(?=$|[\s،,.])|إذا(?=$|[\s،,.])|اذا(?=$|[\s،,.])|هو(?=$|[\s،,.])|هي(?=$|[\s،,.]))[\u0621-\u064A]{2,})/i;
const ATTEMPT_SCOPE_RE = /\b(?:attempted\s+to|tried\s+to|sought\s+to|aimed\s+to|intended\s+to|planned\s+to|proposed\s+to|recommended|pitched|explored|evaluated|prototyped|piloted)\b|(?:حاولت|حاول|سعيت|سعى|اقترحت|اقترح|درست|قيمت|خططت)/i;
const MISSED_RE = /\b(?:missed|fell\s+short\s+of|below\s+target|short\s+of|failed\s+to\s+(?:meet|hit|reach))\b|(?:لم\s+يحقق|لم\s+أحقق|فشل\s+في\s+تحقيق|أقل\s+من\s+المستهدف)/i;
const MET_TARGET_RE = /\b(?:met|hit|exceeded|surpassed|achieved|beat)\b|(?:حققت|حقق|تجاوزت|تجاوز|بلغت)/i;

const ASSIST_MARKER_RE = /\b(?:helped|assisted(?:\s+with|\s+in)?|supported|contributed(?:\s+to)?|participated(?:\s+in)?|co-led|co-authored|co-built|co-created|co-designed|co-owned|co-managed|shadowed|observed|collaborated(?:\s+on|\s+with)?|worked\s+alongside|part\s+of\s+(?:a|the)\s+team|member\s+of\s+(?:a|the)\s+team|under\s+(?:the\s+)?(?:guidance|supervision)\s+of)\b|(?:ساعدت\s+في|ساعدت\s+على|ساعد\s+في|ساهمت\s+في|ساهم\s+في|شاركت\s+في|شارك\s+في|دعمت|تعاونت\s+مع|عملت\s+ضمن\s+فريق)/i;
const ASSIST_MARKER_GLOBAL_RE = new RegExp(ASSIST_MARKER_RE.source, 'gi');

function countRegexMatches(re, str) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const gre = new RegExp(re.source, flags);
  const m = String(str || '').match(gre);
  return m ? m.length : 0;
}

function splitAssistSentences(text) {
  const clean = stripInvisibles(text);
  const out = [];
  for (const line of clean.split(/\r?\n/)) {
    for (const s of splitSentences(line)) {
      for (const part of s.split(/;|—/)) {
        const trimmed = part.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}

const HIERARCHY_QUALIFIERS = [
  { key: 'deputy_head', re: /\bdeputy\s+(?:head|director|chief|manager|lead|cto|ceo|cfo|vp)\b/i, bareRe: /\b(?:head|director|chief|manager|lead|cto|ceo|cfo|vp)\b/i },
  { key: 'assistant_dir', re: /\bassistant\s+(?:director|manager|head|vp|chief)\b/i, bareRe: /\b(?:director|manager|head|vp|chief)\b/i },
  { key: 'associate_mgr', re: /\bassociate\s+(?:director|manager|head|vp|principal|lead)\b/i, bareRe: /\b(?:director|manager|head|vp|principal|lead)\b/i },
  { key: 'acting_role', re: /\b(?:acting|interim)\s+(?:director|manager|head|vp|cto|ceo|cfo|lead)\b/i, bareRe: /\b(?:director|manager|head|vp|cto|ceo|cfo|lead)\b/i },
  { key: 'vice_role', re: /\bvice\s+(?:chair|chairman|president)\b/i, bareRe: /\b(?:chair|chairman|president)\b/i },
  { key: 'junior_role', re: /\b(?:junior|intern|trainee|entry-level)\b/i, bareRe: /\b(?:senior|lead|principal|staff|engineer|developer|analyst)\b/i },
  { key: 'ar_deputy', re: /(?:نائب|نائبة)\s+(?:رئيس|مدير|المدير|الرئيس)/, bareRe: /(?:^|[\s،,])(?:رئيس|رئيسة|مدير|مديرة|المدير|الرئيس)(?=$|[\s،,.])/ },
  { key: 'ar_assistant', re: /(?:مساعد|مساعدة)\s+(?:مدير|المدير|رئيس|الرئيس)/, bareRe: /(?:^|[\s،,])(?:مدير|مديرة|رئيس|رئيسة|المدير|الرئيس)(?=$|[\s،,.])/ },
  { key: 'ar_member', re: /(?:عضو|عضوة)(?=\s|$|[،,.])/, bareRe: /(?:^|[\s،,])(?:رئيس|رئيسة|قائد|قائدة)(?=$|[\s،,.])/ }
];

// Standalone qualifier words that must never be silently dropped from a title/role description.
const GENERAL_HIERARCHY_WORDS = [
  { key: 'deputy', re: /\bdeputy\b/i },
  { key: 'assistant', re: /\bassistant\b/i },
  { key: 'associate', re: /\bassociate\b/i },
  { key: 'junior', re: /\bjunior\b/i },
  { key: 'acting', re: /\bacting\b/i },
  { key: 'interim', re: /\binterim\b/i },
  { key: 'trainee', re: /\btrainee\b/i },
  { key: 'intern', re: /\bintern\b/i },
  { key: 'ar_acting', re: /قائم(?:ة)?\s+بأعمال/ },
  { key: 'ar_deputy_word', re: /(?:^|[\s،,])(?:نائب|نائبة)(?=$|[\s،,.])/ },
  { key: 'ar_assistant_word', re: /(?:^|[\s،,])(?:مساعد|مساعدة)(?=$|[\s،,.])/ },
  { key: 'ar_junior_word', re: /(?:^|[\s،,])(?:مبتدئ|مبتدئة|متدرب|متدربة)(?=$|[\s،,.])/ }
];

const FRACTION_GROUPS = [
  { key: 'fifth', re: /\b(?:a\s+fifth|one[-\s]fifth|1\/5)\b|(?:^|[\s،,])خمس(?=$|[\s،,.])/gi },
  { key: 'third', re: /\b(?:a\s+third|one[-\s]third|1\/3)\b|(?:ثلث)(?![ي])/gi },
  { key: 'two_thirds', re: /\b(?:two[-\s]thirds?|2\/3)\b|(?:ثلثي|ثلثين)/gi },
  { key: 'quarter', re: /\b(?:a\s+quarter|one[-\s]quarter|1\/4)\b|(?:ربع)/gi },
  { key: 'three_quarters', re: /\b(?:three[-\s]quarters?|3\/4)\b|(?:ثلاثة\s+أرباع|ثلاثة\s+ارباع)/gi },
  { key: 'half', re: /\b(?:half|one[-\s]half|1\/2)\b|(?:نصف)/gi },
  { key: 'most', re: /\b(?:most|majority(?:\s+of)?)\b|(?:معظم|أغلب|اغلب|أغلبية|اغلبية)/gi },
  { key: 'all', re: /\b(?:all|every|entire)\b|(?:جميع|كافة|كل)/gi },
  { key: 'few', re: /\b(?:a\s+few|few|handful\s+of|some)\b|(?:بعض|قليل\s+من|بضع)/gi }
];

function extractFractions(text) {
  const clean = stripInvisibles(text);
  const found = [];
  for (const g of FRACTION_GROUPS) {
    const matches = clean.match(g.re);
    if (matches) {
      for (let i = 0; i < matches.length; i++) found.push(g.key);
    }
  }
  return found;
}

const NEUTRAL_CONNECTOR_TOKENS = new Set([
  // English function words allowed in mechanical tightening (NO directional/action verbs like led/built/up/down/more/less/before/after!)
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'for', 'with', 'by', 'on', 'in', 'at', 'from',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'had', 'has', 'have', 'that',
  'this', 'these', 'those', 'it', 'its', 'into', 'over', 'under', 'across', 'through',
  'per', 'via', 'out', 'all', 'also', 'both', 'each', 'while', 'when',
  'where', 'which', 'who', 'whom', 'than', 'then', 'about', 'nearly', 'almost', 'around',
  'used', 'using', 'made', 'helped', 'worked', 'role', 'team',
  'not', 'no', 'did', 'does', 'do', 'never', 'without', 'just', 'only',
  'most', 'few', 'some', 'between', 'during', 'since', 'until', 'within',
  // Arabic function words & prepositions
  'في', 'من', 'على', 'إلى', 'الى', 'عن', 'مع', 'بين', 'بعد', 'قبل', 'خلال', 'منذ', 'حتى',
  'تم', 'كان', 'كانت', 'هو', 'هي', 'هذا', 'هذه', 'ذلك', 'تلك', 'التي', 'الذي', 'الذين',
  'أن', 'ان', 'إن', 'أو', 'او', 'ثم', 'كما', 'لكن', 'ولكن', 'بدون', 'دون', 'غير', 'لم',
  'لا', 'لن', 'ليس', 'ليست', 'لست', 'لسنا', 'كل', 'بعض', 'نحو', 'فقط', 'عند', 'عبر', 'لدى', 'حول',
  'أكثر', 'اكثر', 'أقل', 'اقل', 'تقريبا', 'تقريباً', 'حوالي', 'وقد', 'قد'
]);

function extractContentTokens(text, { preserveRaw = false } = {}) {
  const norm = normalizeArabicForComparison(stripInvisibles(text))
    .toLowerCase()
    .replace(/\[(?:\s*CONFIRM\b[^\]\n]{0,80}|[A-Za-z][A-Za-z0-9_-]*-\d[A-Za-z0-9_-]*)\]/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ');
  const base = norm.split(/\s+/)
    .map(w => w.replace(/^-+|-+$/g, ''))
    .filter(w => w.length >= 2 && !/^\d+$/.test(w) && !NEUTRAL_CONNECTOR_TOKENS.has(w));
  if (preserveRaw) return base;
  return base
    .map(w => stripArabicClitics(w))
    .filter(w => w.length >= 2 && !NEUTRAL_CONNECTOR_TOKENS.has(w));
}

function extractRawLowerTokens(text) {
  return stripInvisibles(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

const LANG_INTRO_BEFORE_RE = /(?:^|[\s,;|(\/:\[])(?:used|using|in|with|wrote|coded|programmed|built|developed|analyzed|learned|knew|mastered|prefer|preferred|via|and|or|like|plus|including|from|into|language|languages|stack|skills?)[ \t]+$/i;

function extractShortTechTokens(text) {
  const clean = stripInvisibles(text);
  const found = [];
  for (const m of clean.matchAll(/(?:^|[\s,;|(\/:\[])(C\+\+|C#|F#|\.NET)(?=$|[\s,;|)\/.:!?\]])/g)) {
    found.push(m[1].toUpperCase());
  }
  // Standalone single-letter uppercase programming languages C / R in any position
  // (catches trailing punctuation like "Used R." / "Used C." while skipping
  // middle initials such as "John C. Doe").
  const singleRe = /(?:^|[\s,;|(\/:\[])([CR])(?=$|[\s,;|)\/.:!?\],])/g;
  for (const m of clean.matchAll(singleRe)) {
    const tokenStart = m.index + m[0].length - 1;
    const afterChar = clean[tokenStart + 1] || '';
    if (afterChar === '.') {
      const afterSlice = clean.slice(tokenStart + 2);
      const beforeSlice = clean.slice(Math.max(0, tokenStart - 32), tokenStart);
      if (/^[ \t]+[A-Z]/.test(afterSlice) && !LANG_INTRO_BEFORE_RE.test(beforeSlice)) {
        continue;
      }
    }
    found.push(m[1]);
  }
  return found;
}

function extractFromToRanges(text) {
  const clean = normalizeArabicForComparison(stripInvisibles(text));
  const pairs = [];
  const normTok = (t) => t.toLowerCase().replace(/,/g, '').replace(/[ \t]+/g, '');
  for (const m of clean.matchAll(/\bfrom[ \t]+([^\s,;()]+(?:[ \t]*(?:%|ms|s|k|m|b|x))?)[ \t]+(?:down[ \t]+to|up[ \t]+to|to)[ \t]+([^\s,;()]+(?:[ \t]*(?:%|ms|s|k|m|b|x))?)/gi)) {
    pairs.push(`${normTok(m[1])}->${normTok(m[2])}`);
  }
  for (const m of clean.matchAll(/من[ \t]+([^\s،,;()]+)[ \t]+(?:إلى|الى)[ \t]+([^\s،,;()]+)/g)) {
    pairs.push(`${normTok(m[1])}->${normTok(m[2])}`);
  }
  return pairs;
}

const BINDING_STOP_NOUNS = new Set([
  'of', 'and', 'or', 'to', 'in', 'the', 'for', 'by', 'with', 'per', 'at', 'on', 'from', 'as', 'is', 'was', 'were',
  'في', 'من', 'على', 'إلى', 'الى', 'مع', 'عن', 'و'
]);

function extractMetricNounBindings(text) {
  const clean = normalizeArabicForComparison(stripInvisibles(text));
  const pairs = [];
  for (const m of clean.matchAll(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)[ \t]*(?:\+|%)?[ \t]+([\p{L}]{2,})/gu)) {
    const num = m[1].replace(/,/g, '');
    if (/^(19|20)\d{2}$/.test(num)) continue;
    const rawNoun = m[2].toLowerCase();
    if (BINDING_STOP_NOUNS.has(rawNoun)) continue;
    const noun = stripArabicClitics(rawNoun);
    pairs.push(`${num}:${noun}`);
  }
  return pairs;
}

function extractEmployerYearBindings(text) {
  const clean = stripInvisibles(text);
  const pairs = [];
  const yrPat = '((?:19|20)\\d{2}(?:[ \\t]*[-–—][ \\t]*(?:(?:19|20)\\d{2}|present|current|الآن))?)';
  const normYr = (y) => y.toLowerCase().replace(/[ \t]+/g, '').replace(/[–—]/g, '-');
  const forwardRe = new RegExp(`([A-Z][A-Za-z0-9&.'-]*(?:[ \\t]+[A-Z][A-Za-z0-9&.'-]*){0,2})[ \\t]*[\\(\\[,:-][ \\t]*${yrPat}`, 'g');
  for (const m of clean.matchAll(forwardRe)) {
    pairs.push(`${m[1].trim().toLowerCase()}@${normYr(m[2])}`);
  }
  return pairs;
}

function extractClausePolaritySubjectBindings(clauses) {
  const bindings = new Map();
  for (const cl of clauses) {
    const dir = getClauseDirection(cl);
    if (!dir) continue;
    const norm = normalizeArabicForComparison(cl).toLowerCase();
    const metrics = [...norm.matchAll(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)[ \t]*(%|\$|ms\b|s\b|k\b|m\b|b\b)?/gi)]
      .filter(m => !/^(19|20)\d{2}$/.test(m[1]))
      .map(m => `${m[1].replace(/,/g, '')}${(m[2] || '').toLowerCase()}`)
      .sort()
      .join('|');
    const tokens = extractContentTokens(cl).filter(t => !DIRECTION_UP_RE.test(t) && !DIRECTION_DOWN_RE.test(t));
    for (const tok of tokens) {
      const sig = `${dir}:${metrics}`;
      if (!bindings.has(tok)) bindings.set(tok, []);
      bindings.get(tok).push(sig);
    }
  }
  return bindings;
}

function extractVerbObjectBindings(text) {
  const clean = stripInvisibles(text);
  const map = new Map();
  for (const line of clean.split(/\r?\n/)) {
    for (const sent of splitSentences(line)) {
      const parts = sent.split(/(?<!\d),(?!\d)|;|—|(?<![ \t])[ \t]+(?:and|but|while|whereas|ولكن|لكن|بينما)[ \t]+/i);
      for (const rawPart of parts) {
        const stripped = rawPart
          .replace(/\[(?:\s*CONFIRM\b[^\]\n]{0,80}|[A-Za-z][A-Za-z0-9_-]*-\d[A-Za-z0-9_-]*)\]/gi, ' ')
          .replace(/^[\s\-•*]+/, '')
          .replace(/^(?:i|we|also|then)\s+/i, '')
          .trim();
        if (!stripped) continue;
        const words = stripped
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
          .split(/\s+/)
          .filter(Boolean);
        if (words.length < 2) continue;
        const verb = words[0];
        if (NEUTRAL_CONNECTOR_TOKENS.has(verb) || /^\d+$/.test(verb) || verb.length < 3) continue;
        const objs = extractContentTokens(words.slice(1).join(' ')).sort();
        if (objs.length === 0) continue;
        if (!map.has(verb)) map.set(verb, []);
        map.get(verb).push(objs.join('|'));
      }
    }
  }
  return map;
}

function getClauseDirection(clause) {
  const up = DIRECTION_UP_RE.test(clause);
  const down = DIRECTION_DOWN_RE.test(clause);
  if (up && !down) return 'up';
  if (down && !up) return 'down';
  return null;
}

function isInsideExemption(text, matchStart, matchEnd) {
  const lower = text.toLowerCase();
  for (const ex of TECHNICAL_EXEMPTIONS) {
    let idx = lower.indexOf(ex);
    while (idx !== -1) {
      const exEnd = idx + ex.length;
      if (matchStart >= idx && matchEnd <= exEnd) return true;
      idx = lower.indexOf(ex, idx + 1);
    }
  }
  return false;
}

function isReportingDirectionFlipped(before, after) {
  const b = stripInvisibles(before).toLowerCase();
  const a = stripInvisibles(after).toLowerCase();
  // EN: "reported to X" vs "X reported to me"
  const bReportsTo = /\breported\s+to\s+(?:the\s+)?([a-z][a-z\s]{1,25}?)(?:[.,;]|$)/i.exec(b);
  const aReportsToMe = /\b([a-z][a-z\s]{1,25}?)\s+reported\s+to\s+(?:me|us)\b/i.exec(a);
  if (bReportsTo && aReportsToMe) return true;

  const bOthersReportToMe = /\breported\s+to\s+(?:me|us)\b/i.test(b);
  const aIReportToOthers = /\breported\s+to\s+(?:the\s+)?(?!me\b|us\b)[a-z]/i.test(a);
  if (bOthersReportToMe && aIReportToOthers) return true;

  // EN: "managed by X" vs "managed X"
  const bManagedBy = /\b(?:managed|supervised|led|directed|mentored|coached)\s+by\s+/i.test(b);
  const aManagedBy = /\b(?:managed|supervised|led|directed|mentored|coached)\s+by\s+/i.test(a);
  const aActiveManage = /\b(?:managed|supervised|led|directed|mentored|coached)\s+(?!by\b)[a-z]/i.test(a);
  if (bManagedBy && !aManagedBy && aActiveManage) return true;

  // General passive "<verb> by <agent>" flip detection (e.g. "Trained by senior engineers." -> "Trained senior engineers.", "Acquired by Oracle." -> "Acquired Oracle.")
  const passiveByRe = /\b([a-z]{3,}ed|taught|led|built|driven|written|given|chosen|shown|seen|taken|made|done|paid|sent|bought|sold|run|held|kept|left|lost|won|met|heard|read|cut|set|put)\s+by\s+[a-z0-9]/gi;
  const countVerbBy = (str) => {
    const counts = new Map();
    for (const m of str.matchAll(passiveByRe)) {
      const v = m[1].toLowerCase();
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    return counts;
  };
  const bPassive = countVerbBy(b);
  const aPassive = countVerbBy(a);
  for (const [verb, bCount] of bPassive.entries()) {
    const aCount = aPassive.get(verb) || 0;
    if (aCount < bCount && new RegExp(`\\b${verb}\\b`, 'i').test(a)) {
      return true;
    }
  }

  // AR: "تحت إدارة" / "أرفع تقاريري إلى" flipped to "أدرت" / "يرفع تقاريره إلي"
  const bArSubordinate = /(?:تحت\s+إدارة|تحت\s+إشراف|قدمت\s+تقاريري\s+إلى|أرفع\s+تقاريري\s+إلى)/.test(b);
  const aArSubordinate = /(?:تحت\s+إدارة|تحت\s+إشراف|قدمت\s+تقاريري\s+إلى|أرفع\s+تقاريري\s+إلى)/.test(a);
  const aArSuperior = /(?:أدرت|أشرفت\s+على|قدم\s+.{1,20}\s+تقاريره\s+إلي|يرفع\s+تقاريره\s+إلي)/.test(a);
  if (bArSubordinate && !aArSubordinate && aArSuperior) return true;

  return false;
}

// ============================================================================
// 5. VOICE HUMANIZER CLASS
// ============================================================================

class VoiceHumanizer {
  detectVoiceIssues(text, options = {}) {
    return VoiceHumanizer.detectVoiceIssues(text, options);
  }

  extractVoiceProfile(samples) {
    return VoiceHumanizer.extractVoiceProfile(samples);
  }

  applyMechanicalPolish(text, options = {}) {
    return VoiceHumanizer.applyMechanicalPolish(text, options);
  }

  verifyRewriteInvariance(before, after, dossier = null, options = {}) {
    return VoiceHumanizer.verifyRewriteInvariance(before, after, dossier, options);
  }

  humanize(text, options = {}) {
    return VoiceHumanizer.humanize(text, options);
  }

  /**
   * Detects English (27) and Arabic (14) AI-writing patterns in CV/cover-letter prose.
   * Respects domain exemptions (e.g., leveraged buyout, pipeline, serverless).
   * Verb swaps are returned strictly as suggestions.
   */
  static detectVoiceIssues(text, options = {}) {
    const input = typeof text === 'string' ? text : '';
    const lang = options.lang || 'auto';
    const issues = [];
    const verbSwaps = [];

    const scanCatalog = (catalog) => {
      for (const pat of catalog) {
        pat.regex.lastIndex = 0;
        const hits = [];
        let m;
        while ((m = pat.regex.exec(input)) !== null) {
          const matchText = m[0];
          const start = m.index;
          const end = start + matchText.length;
          if (isInsideExemption(input, start, end)) continue;
          hits.push({ match: matchText, index: start, end });
          if (matchText.length === 0) pat.regex.lastIndex++;
        }
        const minHits = pat.minHits || 1;
        if (hits.length >= minHits) {
          for (const h of hits) {
            const entry = {
              id: pat.id,
              category: pat.category,
              label: pat.label,
              match: h.match,
              index: h.index,
              suggestionOnly: Boolean(pat.suggestionOnly)
            };
            issues.push(entry);
            if (pat.suggestionOnly) {
              const lower = h.match.toLowerCase();
              const swap = SUGGESTED_VERB_SWAPS.find(s => s.match === lower);
              if (swap) {
                verbSwaps.push({
                  patternId: pat.id,
                  from: h.match,
                  suggest: swap.suggest,
                  note: swap.note,
                  autoApplied: false
                });
              }
            }
          }
        }
      }
    };

    if (lang === 'auto' || lang === 'en') scanCatalog(ENGLISH_VOICE_PATTERNS);
    if (lang === 'auto' || lang === 'ar') scanCatalog(ARABIC_VOICE_PATTERNS);

    const autoFixableCount = issues.filter(i => !i.suggestionOnly).length;
    const score = Math.max(0, 100 - (autoFixableCount * 8) - (verbSwaps.length * 2));

    return {
      issues,
      verbSwaps,
      summary: {
        totalIssues: issues.length,
        englishIssues: issues.filter(i => i.id.startsWith('EN-')).length,
        arabicIssues: issues.filter(i => i.id.startsWith('AR-')).length,
        suggestionOnlyCount: verbSwaps.length,
        score
      }
    };
  }

  /**
   * Builds a lightweight style fingerprint from the candidate's own writing samples.
   */
  static extractVoiceProfile(samples) {
    const list = Array.isArray(samples) ? samples.filter(s => typeof s === 'string' && s.trim()) : (typeof samples === 'string' && samples.trim() ? [samples] : []);
    if (list.length === 0) {
      return {
        sampleCount: 0,
        avgSentenceWords: 0,
        usesBullets: false,
        subjectlessBullets: false,
        script: 'unknown',
        preferredDash: 'hyphen',
        topOpeners: []
      };
    }

    const joined = list.join('\n');
    const lines = joined.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const bulletLines = lines.filter(l => /^[-•*]\s+/.test(l));
    const subjectlessBullets = bulletLines.length > 0 && bulletLines.every(l => !/^[-•*]\s+(?:I|My|We|Our)\b/.test(l));

    const sentences = splitSentences(joined);
    const wordCounts = sentences.map(s => s.split(/\s+/).filter(Boolean).length).filter(n => n > 0);
    const avgSentenceWords = wordCounts.length > 0
      ? Number((wordCounts.reduce((a, b) => a + b, 0) / wordCounts.length).toFixed(1))
      : 0;

    const arabicChars = (joined.match(/[\u0600-\u06FF]/g) || []).length;
    const latinChars = (joined.match(/[A-Za-z]/g) || []).length;
    let script = 'en';
    if (arabicChars > 0 && latinChars > 0) script = 'bilingual';
    else if (arabicChars > 0) script = 'ar';

    const openerCounts = new Map();
    for (const b of bulletLines) {
      const firstWord = b.replace(/^[-•*]\s+/, '').split(/\s+/)[0];
      if (firstWord && firstWord.length > 2) {
        const key = firstWord.replace(/[^\p{L}]/gu, '');
        if (key) openerCounts.set(key, (openerCounts.get(key) || 0) + 1);
      }
    }
    const topOpeners = [...openerCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([word]) => word);

    return {
      sampleCount: list.length,
      avgSentenceWords,
      usesBullets: bulletLines.length > 0,
      subjectlessBullets,
      script,
      preferredDash: /\d\s*[–]\s*(?:\d|Present|الآن)/.test(joined) ? 'en-dash' : 'hyphen',
      topOpeners
    };
  }

  /**
   * Applies strictly safe mechanical polish only:
   * - Collapses repeated horizontal spaces (preserving leading indentation & bullets)
   * - Collapses 3+ consecutive newlines to 2
   * - Fixes accidental duplicate punctuation (`..` when not `...`, `,,`, `  ,`)
   * - Removes accidental adjacent duplicate function words (`the the`, `and and`, `في في`)
   *
   * NEVER adds "I", humor, anecdotes, opinions, or deliberate errors.
   * NEVER swaps verbs, alters metrics/dates/tags/dashes, or drops JD keywords.
   */
  static applyMechanicalPolish(text, options = {}) {
    if (typeof text !== 'string') return '';
    let out = text.replace(/\r\n/g, '\n');

    // Trim trailing spaces on each line and collapse internal runs of spaces/tabs
    out = out.split('\n').map(line => {
      const indentMatch = line.match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1] : '';
      const rest = line.slice(indent.length).replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/g, '');
      return indent + rest;
    }).join('\n');

    // Collapse excessive blank lines (3+ -> 2)
    out = out.replace(/\n{3,}/g, '\n\n');

    // Clean space before comma/period/semicolon/colon (skip URLs & Arabic/English decimals)
    out = out.replace(/[ \t]+([,;:])/g, '$1');
    out = out.replace(/([A-Za-z0-9\u0600-\u06FF])[ \t]+\.(?!\.)/g, '$1.');

    // Collapse accidental double commas or double periods (preserve ellipsis `...`)
    out = out.replace(/,{2,}/g, ',');
    out = out.replace(/(?<!\.)\.\.(?!\.)/g, '.');

    // Remove duplicate consecutive function words (case-insensitive)
    out = out.replace(/\b(the|and|or|in|on|at|to|for|with|of|a|an)\s+\1\b/gi, '$1');
    out = out.replace(/(^|\s)(في|من|على|إلى|عن|مع)\s+\2(?=\s|$)/g, '$1$2');

    // Ensure no trailing blank noise if caller passed a single line
    if (!options.preserveOuterWhitespace && !text.includes('\n')) {
      out = out.trim();
    }

    return out;
  }

  /**
   * Fail-closed, all-or-nothing rewrite invariance verifier.
   * On ANY violation, acceptedText strictly equals `before`.
   */
  static verifyRewriteInvariance(before, after, dossier = null, options = {}) {
    const reasons = [];
    const addReason = (code, details) => reasons.push({ code, details });

    const orig = typeof before === 'string' ? before : '';
    const candidate = typeof after === 'string' ? after : '';

    // 1. Empty / whitespace / zero-width / BiDi-only rejection
    if (isBlankOrInvisible(candidate)) {
      addReason('EMPTY_OR_INVISIBLE_REWRITE', 'Rewrite is empty, whitespace-only, or contains only zero-width/BiDi characters.');
      return { valid: false, passed: false, acceptedText: orig, reasons };
    }

    // Reject newly injected invisible zero-width/BiDi control characters
    const origInvisCount = (orig.match(ZERO_WIDTH_BIDI_RE) || []).length;
    const candInvisCount = (candidate.match(ZERO_WIDTH_BIDI_RE) || []).length;
    if (candInvisCount > origInvisCount) {
      addReason('INVISIBLE_CONTROL_INJECTION', 'Rewrite introduced hidden zero-width or BiDi control characters.');
    }

    const bClean = stripInvisibles(orig);
    const aClean = stripInvisibles(candidate);

    // 2. Claim IDs [C-xx] and [CONFIRM] preservation
    const bTags = extractClaimTags(bClean);
    const aTags = extractClaimTags(aClean);
    if (!multisetEquals(bTags, aTags)) {
      addReason('CLAIM_TAG_MISMATCH', `Claim/[CONFIRM] tags changed: before=[${bTags.join(', ')}], after=[${aTags.join(', ')}].`);
    }

    // 3. Exact metric preservation (including Arabic digits normalized for comparison)
    const bMetrics = extractCanonicalMetrics(bClean);
    const aMetrics = extractCanonicalMetrics(aClean);
    if (!multisetEquals(bMetrics, aMetrics)) {
      addReason('METRIC_MISMATCH', `Metrics altered or dropped: before=[${bMetrics.join(', ')}], after=[${aMetrics.join(', ')}].`);
    }

    // 4. Unit / rate preservation (per minute vs per second, سنوياً vs شهرياً, etc.)
    const bRates = extractRateUnits(bClean);
    const aRates = extractRateUnits(aClean);
    if (!multisetEquals(bRates, aRates)) {
      addReason('RATE_UNIT_MISMATCH', `Rate/frequency unit changed: before=[${bRates.join(', ')}], after=[${aRates.join(', ')}].`);
    }

    // 5. Qualifier preservation (nearly, almost, about, at most, fewer than, تقريباً, نحو, etc.)
    const bQuals = extractQualifiers(bClean);
    const aQuals = extractQualifiers(aClean);
    if (!multisetEquals(bQuals, aQuals)) {
      addReason('QUALIFIER_MISMATCH', `Numeric/scope qualifier changed or dropped: before=[${bQuals.join(', ')}], after=[${aQuals.join(', ')}].`);
    }

    // 6. Date preservation
    const bDates = extractNormalizedDates(bClean);
    const aDates = extractNormalizedDates(aClean);
    if (!multisetEquals(bDates, aDates)) {
      addReason('DATE_MISMATCH', `Dates altered or dropped: before=[${bDates.join(', ')}], after=[${aDates.join(', ')}].`);
    }

    // 7. Temporal-metric binding (prevents swapping May/June percentages)
    const bBindings = extractTemporalMetricBindings(bClean);
    const aBindings = extractTemporalMetricBindings(aClean);
    for (const [anchor, metricsSet] of bBindings.entries()) {
      const aSet = aBindings.get(anchor);
      if (!aSet || !multisetEquals([...metricsSet], [...aSet])) {
        addReason('TEMPORAL_METRIC_SWAP', `Metric binding for "${anchor}" changed: before=[${[...metricsSet].join(', ')}], after=[${aSet ? [...aSet].join(', ') : 'none'}].`);
      }
    }

    // 7b. Ordered "from X to Y" range binding
    const bRanges = extractFromToRanges(bClean);
    const aRanges = extractFromToRanges(aClean);
    if (!multisetEquals(bRanges, aRanges)) {
      addReason('RANGE_ORDER_FLIP', `From/to range order altered: before=[${bRanges.join(', ')}], after=[${aRanges.join(', ')}].`);
    }

    // 7c. Metric-to-noun binding (prevents swapping "5 engineers and 20 vendors" -> "20 engineers and 5 vendors")
    const bMN = extractMetricNounBindings(bClean);
    const aMN = extractMetricNounBindings(aClean);
    if (bMN.length > 0 && !multisetEquals(bMN, aMN)) {
      addReason('METRIC_NOUN_SWAP', `Metric-noun binding altered: before=[${bMN.join(', ')}], after=[${aMN.join(', ')}].`);
    }

    // 7d. Employer-year binding (prevents swapping employers across "(2015-2023)" / "(2023-2024)")
    const bEmpYr = extractEmployerYearBindings(bClean);
    const aEmpYr = extractEmployerYearBindings(aClean);
    if (bEmpYr.length > 0 && !multisetEquals(bEmpYr, aEmpYr)) {
      addReason('TEMPORAL_ENTITY_SWAP', `Employer-year binding altered: before=[${bEmpYr.join(', ')}], after=[${aEmpYr.join(', ')}].`);
    }

    // 8. Clause-level polarity, negation/attempt, and dropped-assist-verb binding
    const bClauses = splitVoiceClauses(bClean);
    const aClauses = splitVoiceClauses(aClean);

    // 8a. Subject-polarity-metric binding across clauses (catches "Revenue rose 10%. Costs fell 20%." -> "Costs rose 10%. Revenue fell 20%.")
    const bSubjPol = extractClausePolaritySubjectBindings(bClauses);
    const aSubjPol = extractClausePolaritySubjectBindings(aClauses);
    for (const [tok, bSigs] of bSubjPol.entries()) {
      const aSigs = aSubjPol.get(tok) || [];
      if (!multisetEquals(bSigs, aSigs)) {
        addReason('CLAUSE_POLARITY_FLIP', `Subject "${tok}" polarity/metric binding changed: before=[${bSigs.join(', ')}], after=[${aSigs.join(', ') || 'none'}].`);
      }
    }

    // 8a-ii. Comma/and/semicolon verb-object pair binding
    // Catches "Managed vendor team, advised legal team" -> "Managed legal team, advised vendor team"
    const bVerbObjs = extractVerbObjectBindings(bClean);
    const aVerbObjs = extractVerbObjectBindings(aClean);
    const sharedVerbs = [...bVerbObjs.keys()].filter(v => aVerbObjs.has(v));
    if (sharedVerbs.length >= 2) {
      for (const verb of sharedVerbs) {
        const bList = bVerbObjs.get(verb);
        const aList = aVerbObjs.get(verb);
        if (!multisetEquals(bList, aList)) {
          addReason('VERB_OBJECT_SWAP', `Verb-object binding changed for "${verb}": before=[${bList.join('; ')}], after=[${aList.join('; ')}].`);
        }
      }
    }

    // 8b. Clause-merge negation preservation (if a negated segment in `before` covers token X, `after` must keep X negated!)
    const bNegSegs = splitNegationSegments(normalizeArabicForNegation(bClean));
    const aNegSegs = splitNegationSegments(normalizeArabicForNegation(aClean));
    const aNegTokens = new Set();
    for (const seg of aNegSegs) {
      if (NEGATION_SCOPE_RE.test(seg)) {
        for (const tok of extractContentTokens(seg)) aNegTokens.add(tok);
      }
    }
    for (const seg of bNegSegs) {
      if (!NEGATION_SCOPE_RE.test(seg)) continue;
      const bNegToks = extractContentTokens(seg);
      for (const tok of bNegToks) {
        if (aNegTokens.size === 0 || (!aNegTokens.has(tok) && extractContentTokens(aClean).includes(tok))) {
          addReason('NEGATION_SCOPE_FLIP', `Negated scope for "${tok}" was lost or moved out of negation: "${seg}".`);
          break;
        }
      }
    }

    // 8c. Per-sentence assist-marker multiset count & token binding preservation
    const bAssistCount = countRegexMatches(ASSIST_MARKER_GLOBAL_RE, bClean);
    const aAssistCount = countRegexMatches(ASSIST_MARKER_GLOBAL_RE, aClean);
    if (aAssistCount < bAssistCount) {
      addReason('DROPPED_ASSIST_QUALIFIER', `Assist/shared-credit count decreased: before=${bAssistCount}, after=${aAssistCount}.`);
    } else if (bAssistCount > 0) {
      const aAssistTokens = new Set();
      for (const s of splitAssistSentences(aClean)) {
        if (ASSIST_MARKER_RE.test(s)) {
          for (const tok of extractContentTokens(s)) aAssistTokens.add(tok);
        }
      }
      const aAllTokens = new Set(extractContentTokens(aClean));
      for (const s of splitAssistSentences(bClean)) {
        if (!ASSIST_MARKER_RE.test(s)) continue;
        for (const tok of extractContentTokens(s)) {
          if (aAllTokens.has(tok) && !aAssistTokens.has(tok)) {
            addReason('DROPPED_ASSIST_QUALIFIER', `Assist-scoped token "${tok}" moved out of assist qualifier: "${s}".`);
            break;
          }
        }
      }
    }

    const usedAfterIdx = new Set();
    for (let bi = 0; bi < bClauses.length; bi++) {
      const bc = bClauses[bi];
      const bTokens = new Set(extractContentTokens(bc));
      // Match to the best unused clause in `after` by content-token overlap (tie-break by position)
      let bestAi = -1;
      let bestScore = -1;
      for (let ai = 0; ai < aClauses.length; ai++) {
        if (usedAfterIdx.has(ai)) continue;
        const aTokens = new Set(extractContentTokens(aClauses[ai]));
        let overlap = 0;
        for (const t of bTokens) if (aTokens.has(t)) overlap++;
        const score = overlap * 10 - Math.abs(ai - bi);
        if (score > bestScore && (overlap > 0 || aClauses.length === bClauses.length)) {
          bestScore = score;
          bestAi = ai;
        }
      }
      if (bestAi === -1 && bClauses.length === aClauses.length && !usedAfterIdx.has(bi)) {
        bestAi = bi;
      }
      if (bestAi === -1) continue;
      usedAfterIdx.add(bestAi);
      const ac = aClauses[bestAi];

      // (a) Polarity / direction flip (catches repeated metrics like Increased revenue 20%. Increased costs 20% -> Reduced costs 20%)
      const bDir = getClauseDirection(bc);
      const aDir = getClauseDirection(ac);
      if (bDir && aDir && bDir !== aDir) {
        addReason('CLAUSE_POLARITY_FLIP', `Clause direction flipped from "${bDir}" to "${aDir}": "${bc}" -> "${ac}".`);
      } else if (bDir && !aDir) {
        addReason('CLAUSE_POLARITY_DROPPED', `Clause direction "${bDir}" was dropped: "${bc}" -> "${ac}".`);
      }

      // (b) Explicit / implicit negation scope (strip diacritics/tatweel & handle attached Arabic و/ف)
      const bNeg = NEGATION_SCOPE_RE.test(normalizeArabicForNegation(bc));
      const aNeg = NEGATION_SCOPE_RE.test(normalizeArabicForNegation(ac));
      if (bNeg !== aNeg) {
        addReason('NEGATION_SCOPE_FLIP', `Negation scope altered: "${bc}" -> "${ac}".`);
      }

      // (c) Attempt / proposal vs achieved flip
      const bAttempt = ATTEMPT_SCOPE_RE.test(bc);
      const aAttempt = ATTEMPT_SCOPE_RE.test(ac);
      if (bAttempt && !aAttempt) {
        addReason('ATTEMPT_SCOPE_FLIP', `Attempt/proposal qualifier dropped: "${bc}" -> "${ac}".`);
      }

      // (d) missed <-> met/exceeded flip
      const bMissed = MISSED_RE.test(bc);
      const aMet = MET_TARGET_RE.test(ac);
      const bMet = MET_TARGET_RE.test(bc);
      const aMissed = MISSED_RE.test(ac);
      if ((bMissed && aMet) || (bMet && aMissed)) {
        addReason('TARGET_OUTCOME_FLIP', `Target outcome flipped (missed vs met): "${bc}" -> "${ac}".`);
      }

      // (e) General dropped-assist-verb guard (works for ANY verb!)
      const bAssist = ASSIST_MARKER_RE.test(bc);
      const aAssist = ASSIST_MARKER_RE.test(ac);
      if (bAssist && !aAssist) {
        addReason('DROPPED_ASSIST_QUALIFIER', `Assist/shared-credit qualifier dropped: "${bc}" -> "${ac}".`);
      }
    }

    // 9. Deputy / hierarchy qualifier drop guard (multiset count comparison)
    for (const hq of HIERARCHY_QUALIFIERS) {
      const bCount = countRegexMatches(hq.re, bClean);
      const aCount = countRegexMatches(hq.re, aClean);
      if (bCount > aCount && hq.bareRe.test(aClean)) {
        addReason('HIERARCHY_FLIP', `Role/hierarchy qualifier "${hq.key}" count decreased (${bCount} -> ${aCount}).`);
      }
    }
    for (const gw of GENERAL_HIERARCHY_WORDS) {
      const bCount = countRegexMatches(gw.re, bClean);
      const aCount = countRegexMatches(gw.re, aClean);
      if (bCount > aCount) {
        addReason('HIERARCHY_FLIP', `Hierarchy/seniority qualifier "${gw.key}" count decreased (${bCount} -> ${aCount}).`);
      }
    }

    // 10. Reporting direction flip guard
    if (isReportingDirectionFlipped(bClean, aClean)) {
      addReason('REPORTING_DIRECTION_FLIP', 'Reporting or management direction appears reversed.');
    }

    // 11. Fraction / proportion flip guard
    const bFracs = extractFractions(bClean);
    const aFracs = extractFractions(aClean);
    if (!multisetEquals(bFracs, aFracs)) {
      addReason('FRACTION_FLIP', `Fraction/proportion changed: before=[${bFracs.join(', ')}], after=[${aFracs.join(', ')}].`);
    }

    // 12. Verb-agnostic ungrounded-addition guard (rejects newly appended ungrounded tokens/clauses)
    // Add both raw and clitic-stripped Arabic forms so roots like فريق match وفريق/بالفريق/للفريق without mangling root letters.
    const allowedTokens = new Set();
    const addAllowedToken = (tok) => {
      if (!tok) return;
      allowedTokens.add(tok);
      const stripped = stripArabicClitics(tok);
      if (stripped && stripped.length >= 2) allowedTokens.add(stripped);
    };
    for (const tok of extractContentTokens(bClean, { preserveRaw: true })) addAllowedToken(tok);
    const allowedShortTech = new Set(extractShortTechTokens(bClean));
    // Permit explicit suggestion-swap target words ONLY when the matching source verb is in `before`.
    for (const rawTok of extractRawLowerTokens(bClean)) {
      const swapTargets = SUGGESTION_SWAP_PAIRS[rawTok];
      if (swapTargets) {
        for (const t of swapTargets) addAllowedToken(t);
      }
    }
    if (dossier && typeof dossier === 'object') {
      for (const clm of dossier.claims || []) {
        if (clm && (clm.status == null || clm.status === 'VERIFIED') && clm.pendingConfirmation !== true && !claimHasConfirmMarker(clm)) {
          for (const tok of extractContentTokens(clm.text || '', { preserveRaw: true })) addAllowedToken(tok);
          for (const st of extractShortTechTokens(clm.text || '')) allowedShortTech.add(st);
          for (const t of clm.tools || []) {
            if (hasConfirmMarker(t)) continue;
            for (const tok of extractContentTokens(String(t), { preserveRaw: true })) addAllowedToken(tok);
            for (const st of extractShortTechTokens(String(t))) allowedShortTech.add(st);
          }
        }
      }
    }
    // Allow plain swap-target words if explicitly passed in opts.allowedTokens
    if (Array.isArray(options.allowedTokens)) {
      for (const tok of options.allowedTokens) addAllowedToken(String(tok).toLowerCase());
    }
    const afterRawTokens = extractContentTokens(aClean, { preserveRaw: true });
    const ungrounded = [...new Set(afterRawTokens.filter(t => {
      if (allowedTokens.has(t)) return false;
      const stripped = stripArabicClitics(t);
      return !(stripped && stripped.length >= 2 && allowedTokens.has(stripped));
    }))];
    const afterShortTech = extractShortTechTokens(aClean);
    const ungroundedShort = [...new Set(afterShortTech.filter(t => !allowedShortTech.has(t)))];
    if (ungrounded.length > 0 || ungroundedShort.length > 0) {
      const combined = [...ungrounded, ...ungroundedShort];
      addReason('UNGROUNDED_ADDITION', `Rewrite introduced ungrounded content token(s): ${combined.join(', ')}.`);
    }

    // 13. Full ClaimVerifier check when dossier is provided
    if (dossier && typeof dossier === 'object') {
      const claimCheck = ClaimVerifier.verifyDraft(dossier, candidate, {
        claimIds: options.claimIds || [],
        targetCompany: options.targetCompany
      });
      if (!claimCheck.passed) {
        addReason('CLAIM_VERIFIER_FAILED', `ClaimVerifier rejected rewrite with ${claimCheck.violations.length} violation(s): ${claimCheck.violations.map(v => v.code).join(', ')}.`);
      }
    }

    const passed = reasons.length === 0;
    return {
      valid: passed,
      passed,
      acceptedText: passed ? candidate : orig,
      reasons
    };
  }

  /**
   * High-level humanizer entry point.
   * - Always detects EN (27) + AR (14) AI-writing patterns and reports suggestion-only verb swaps.
   * - If `options.candidateRewrite` is supplied, validates it fail-closed against `text`.
   * - Otherwise runs `applyMechanicalPolish(text)` (safe whitespace/punctuation cleanup only)
   *   and verifies it fail-closed against `text`.
   */
  static humanize(text, options = {}) {
    const original = typeof text === 'string' ? text : '';
    const detection = VoiceHumanizer.detectVoiceIssues(original, { lang: options.lang || 'auto' });
    const voiceProfile = VoiceHumanizer.extractVoiceProfile(options.voiceSamples || [original]);

    const proposed = typeof options.candidateRewrite === 'string'
      ? options.candidateRewrite
      : VoiceHumanizer.applyMechanicalPolish(original, options);

    const invariance = VoiceHumanizer.verifyRewriteInvariance(
      original,
      proposed,
      options.dossier || null,
      options
    );

    const output = invariance.passed ? invariance.acceptedText : original;
    return {
      original,
      output,
      changed: output !== original,
      accepted: invariance.passed,
      rejectedReasons: invariance.reasons,
      issues: detection.issues,
      verbSwaps: detection.verbSwaps,
      suggestions: detection.verbSwaps.map(s => `Consider "${s.from}" -> "${s.suggest}" (suggestion only)`),
      summary: detection.summary,
      voiceProfile
    };
  }
}

const PASSIVE_DUTY_RE = /^(?:responsible\s+for|duties\s+included|tasked\s+with|worked\s+on|helped\s+with|المسؤول\s+عن|المسؤولة\s+عن|مهامي\s+شملت|كنت\s+مسؤول)/i;
const AR_CALQUE_PATTERNS = [
  { re: /لعب(?:ت)?\s+دورا?\s+محوريا?/u, suggestion: 'Use concrete ownership verb (e.g., قاد / نفذ / طور)' },
  { re: /على\s+المستوى\s+العالمي/u, suggestion: 'Replace vague praise with verified scope or benchmark' },
  { re: /تم\s+تحقيق\s+العديد\s+من/u, suggestion: 'Replace passive filler with specific verified outcomes' }
];

/**
 * CV craft & rhythm analyzer (non-mutating, zero fabrication).
 * Never demands metrics that are absent from the dossier; flags weak phrasing,
 * duplicate 6-word shingles, repeated openers, oversized bullets, and AR calques.
 */
function analyzeCvCraft(docOrText, options = {}) {
  const bullets = [];
  let summaryText = '';
  if (typeof docOrText === 'string') {
    for (const raw of docOrText.split(/\r?\n/)) {
      const line = raw.trim();
      if (/^[-*•▪]\s+/.test(line)) bullets.push(line.replace(/^[-*•▪]\s+/, '').trim());
    }
  } else if (docOrText && typeof docOrText === 'object') {
    summaryText = docOrText.summary && typeof docOrText.summary === 'object'
      ? String(docOrText.summary.text || '')
      : String(docOrText.summary || '');
    for (const exp of (docOrText.experience || [])) {
      for (const b of (exp.bullets || [])) {
        bullets.push(typeof b === 'string' ? b.trim() : String((b && b.text) || '').trim());
      }
    }
  }

  const findings = [];
  const openerCounts = new Map();
  const shingleCounts = new Map();
  let duplicateShingleHits = 0;
  let totalShingles = 0;
  let weakCount = 0;

  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    if (!b) continue;
    const words = b.split(/\s+/).filter(Boolean);
    const opener = (words[0] || '').toLowerCase().replace(/[^a-z\u0600-\u06FF]/g, '');
    if (opener.length >= 3) openerCounts.set(opener, (openerCounts.get(opener) || 0) + 1);

    let isWeak = false;
    if (PASSIVE_DUTY_RE.test(b)) {
      findings.push({ code: 'PASSIVE_DUTY_LEAD', index: i, message: `Bullet opens with passive duty wording: "${b.slice(0, 60)}"` });
      isWeak = true;
    }
    if (words.length > 36) {
      findings.push({ code: 'BULLET_TOO_LONG', index: i, message: `Bullet exceeds 2-line target (${words.length} words)` });
    }
    if (words.length < 5) {
      findings.push({ code: 'BULLET_TOO_THIN', index: i, message: `Bullet lacks concrete scope/outcome (${words.length} words)` });
      isWeak = true;
    }
    for (const calque of AR_CALQUE_PATTERNS) {
      if (calque.re.test(b)) {
        findings.push({ code: 'AR_CALQUE', index: i, message: calque.suggestion });
      }
    }
    if (isWeak) weakCount++;

    // 6-word shingle duplication tracking
    const normWords = words.map(w => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
    for (let j = 0; j <= normWords.length - 6; j++) {
      const sh = normWords.slice(j, j + 6).join(' ');
      totalShingles++;
      const prev = shingleCounts.get(sh) || 0;
      if (prev >= 1) duplicateShingleHits++;
      shingleCounts.set(sh, prev + 1);
    }
  }

  for (const [opener, count] of openerCounts.entries()) {
    if (count >= 3) {
      findings.push({ code: 'REPEATED_OPENER', opener, count, message: `Bullet opener "${opener}" repeats ${count} times; vary verbs truthfully.` });
    }
  }

  const summaryWords = summaryText.trim() ? summaryText.trim().split(/\s+/).length : 0;
  if (summaryWords > 85) {
    findings.push({ code: 'SUMMARY_LONG', wordCount: summaryWords, message: `Summary is ${summaryWords} words (target 40–75 words).` });
  }

  const weakBulletShare = bullets.length > 0 ? Number((weakCount / bullets.length).toFixed(4)) : 0;
  const duplicateShingleRatio = totalShingles > 0 ? Number((duplicateShingleHits / totalShingles).toFixed(4)) : 0;

  return {
    bulletCount: bullets.length,
    summaryWords,
    weakBulletShare,
    duplicateShingleRatio,
    findings,
    clean: findings.length === 0,
    language: options.lang || 'auto'
  };
}

module.exports = {
  VoiceHumanizer,
  ENGLISH_VOICE_PATTERNS,
  ARABIC_VOICE_PATTERNS,
  TECHNICAL_EXEMPTIONS,
  SUGGESTED_VERB_SWAPS,
  SUGGESTION_SWAP_PAIRS,
  analyzeCvCraft
};
