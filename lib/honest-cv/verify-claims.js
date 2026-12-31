#!/usr/bin/env node
'use strict';

/**
 * JobHunt Crew — Deterministic Claim Verifier Engine
 *
 * Standalone executable CLI and library module for AST/NLP entity extraction
 * and claim verification against structured candidate dossiers.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

const fs = require('fs');
const path = require('path');
const { resolveSkillQuarantine, hasConfirmMarker, claimHasConfirmMarker, metricToText, TITLE_STATUS_KEYS } = require('./dossier');

const VIOLATION_CODES = {
  METRIC_INFLATION: 'METRIC_INFLATION',
  UNSUPPORTED_TOOL: 'UNSUPPORTED_TOOL',
  UNVERIFIED_TECHNOLOGY: 'UNVERIFIED_TECHNOLOGY',
  TRANSPLANTED_EMPLOYER: 'TRANSPLANTED_EMPLOYER',
  AUTHORSHIP_INFLATION: 'AUTHORSHIP_INFLATION',
  SCOPE_INFLATION: 'SCOPE_INFLATION',
  ROLE_INFLATION: 'ROLE_INFLATION',
  TITLE_INFLATION: 'TITLE_INFLATION',
  UNTAGGED_METRIC: 'UNTAGGED_METRIC',
  FABRICATED_CREDENTIAL: 'FABRICATED_CREDENTIAL',
  FABRICATED_DEGREE: 'FABRICATED_DEGREE',
  FABRICATED_PATENT: 'FABRICATED_PATENT',
  FABRICATED_AWARD: 'FABRICATED_AWARD',
  FABRICATED_ENDORSEMENT: 'FABRICATED_ENDORSEMENT',
  TIMELINE_DISCREPANCY: 'TIMELINE_DISCREPANCY',
  UNVERIFIED_CLAIM: 'UNVERIFIED_CLAIM',
  UNVERIFIED_CERTIFICATION: 'UNVERIFIED_CERTIFICATION',
  UNVERIFIED_AWARD: 'UNVERIFIED_AWARD',
  UNVERIFIED_TAG: 'UNVERIFIED_TAG',
  UNGROUNDED_CITATION: 'UNGROUNDED_CITATION',
  UNKNOWN_EMPLOYER: 'UNKNOWN_EMPLOYER',
  UNVERIFIED_EMPLOYER: 'UNVERIFIED_EMPLOYER',
  POLARITY_FLIP: 'POLARITY_FLIP',
  NEGATION_FLIP: 'NEGATION_FLIP'
};

/**
 * Comparison-only Arabic normalization. Never mutates original text returned
 * to callers or printed in violation messages.
 */
function normalizeArabicForComparison(input) {
  if (!input || typeof input !== 'string') return '';
  let s = input;
  // Strip diacritics (tashkeel) and tatweel elongation for comparison only
  s = s.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
  // Convert Eastern Arabic-Indic (٠-٩) and Extended Arabic-Indic (۰-۹) digits to ASCII
  s = s.replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660));
  s = s.replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
  // Arabic decimal / thousands separators & percent sign
  s = s.replace(/\u066B/g, '.').replace(/\u066C/g, ',');
  s = s.replace(/٪/g, '%');
  s = s.replace(/\s*(?:بالمئة|بالميه|في\s+المئة|في\s+المية)/g, '%');
  // Currency: ريال سعودي / ر.س / ريال -> SAR (only when adjacent to digits)
  s = s.replace(/(?<![\d.,])(\d[\d,.]*)\s*(?:ريال\s+سعودي|ريالاً|ريالا|ريال|ر\.س\.?)/g, 'SAR $1');
  s = s.replace(/(?:ريال\s+سعودي|ر\.س\.?)\s*(\d[\d,.]*)/g, 'SAR $1');
  // Common Arabic comparatives (before stripping standalone words)
  s = s.replace(/(?:أكثر|اكثر)\s+من\s+/g, 'more than ');
  s = s.replace(/(?:أقل|اقل)\s+من\s+/g, 'less than ');
  s = s.replace(/(?:نحو|حوالي|قرابة|تقريبا|تقريبًا|قريب\s+من)\s+/g, 'approximately ');
  // Common Arabic nouns for duration & headcount (cannot use \b after Arabic chars in JS regex)
  s = s.replace(/(?<![\d.,])(\d[\d,.]*\+?)\s*(?:سنوات|سنة|سنه|أعوام|اعوام|عاما|عامًا|عام)(?=$|[\s،,;:.)\]])/g, '$1 years');
  s = s.replace(/(?<![\d.,])(\d[\d,.]*\+?)\s*(?:سنتين|عامين)(?=$|[\s،,;:.)\]])/g, '2 years');
  s = s.replace(/(?<![\d.,])(\d[\d,.]*\+?)\s*(?:مهندسين|مهندسون|مهندسا|مهندسًا|مهندس)(?=$|[\s،,;:.)\]])/g, '$1 engineers');
  return s;
}

// Uses of the letter C that are not the language. "C++" and "C#" need no entry: every C pattern below refuses a trailing + or #.
const NON_LANGUAGE_C_RES = [
  /\bObjective[-\s]?C\b/gi,
  /\bCI\s*\/\s*CD\b/gi,
  /\bA\s*\/\s*C\b/gi,
  /\bC\s*\/\s*O\b/gi,
  /\bUSB[-\s]?C\b/gi,
  /[\u00B0\u00BA]\s*C\b/g,
  /\bC-(?:suite|level|section|corp|clamp|reactive|band|span|rate|type|class|drive|string|arm|form)\b/gi,
  // Middle initials: "John C. Doe", "C. S. Lewis", "C.E.O."
  /\b[A-Z][a-z]+\s+C\.\s+[A-Z][a-z]+\b/g,
  /\b[A-Z]\.\s*C\.\s+[A-Z][a-z]+\b/g,
  /\bC\.\s*[A-Z]\./g,
  /\b(?:Mr|Mrs|Ms|Dr|Prof)\.\s*C\./gi,
  // Classifiers before C: Grade C, Vitamin C, Series C, Section C, etc.
  /\b(?:grade|vitamin|hepatitis|protein|series|section|part|track|option|class|type|plan|level|group|band|zone|tier|building|wing|annex|appendix|exhibit|table|figure|column|row|block|gate|terminal|concourse|room|suite|unit|lot|deck|category|clause|article|schedule|item|phase|stage|wave|module|model|version|step|route|pier|bay|dock|berth|slot|cell|channel|port|pin|bus|bank|drive|disk|volume|line|team|got\s+a|scored\s+a|received\s+a|earned\s+a)\s+C\b/gi,
  /\bC's\b/g
];

/** Masks non-language uses of C with same-length filler, so match offsets still line up with the original text. */
function maskNonLanguageC(text) {
  return NON_LANGUAGE_C_RES.reduce((s, re) => s.replace(re, m => 'x'.repeat(m.length)), String(text));
}

/**
 * Careful standalone C programming language detector.
 * Flags: "C", "- C", "Developed firmware in C.", "C/C++", "Skills: C, Python".
 * Avoids false positives on: Objective-C, C-suite, C-level, John C. Doe,
 * Grade C, Vitamin C, °C, A/C, C/O, C++, C#, CI/CD, USB-C, Series C, etc.
 */
function mentionsStandaloneC(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  // Explicit C/C++ always mentions standalone C
  if (/(?<![A-Za-z0-9-])C\s*\/\s*C\+\+(?!\w)/.test(rawText)) return true;

  const s = maskNonLanguageC(rawText);

  // 1. Programming language context (uppercase C)
  if (/(?<![A-Za-z0-9-])C\s+(?:programming|language|code|codebase|compiler|runtime|libraries|library|headers?|firmware|kernel|drivers?|pointers?|modules?|development|developer|engineer|experience|exposure|background|usage|knowledge|proficiency|familiarity|expertise|skills?|APIs?|services?|systems?|applications?|apps?|extensions?|bindings?)(?![A-Za-z0-9-])/i.test(s)) {
    return true;
  }
  if (/(?<![A-Za-z0-9-])C(?:\s+(?:was|is)\s+(?:used|adopted|chosen|selected|introduced|deployed)\b|\s*\(\s*\d)|\(\s*C\s*,/.test(s)) return true;
  const cPassiveRe = /(?<![A-Za-z0-9-])(C)\s+(?:(?:was|were|is|are|has|have|had)\s+(?:not|never|n't)\b|(?:wasn't|weren't|isn't|aren't|hasn't|haven't|hadn't)\b|(?:not|never)\s+(?:used|adopted|deployed|implemented|supported|required)\b)/gi;
  for (const m of s.matchAll(cPassiveRe)) {
    if (m[1] === 'C') return true;
  }
  const cCtxRe = /\b(?:in|using|used|use|with|via|wrote|write|written|coded|code|programmed|program|built|build|developed|develop|implemented|implement|maintained|maintain|adopted|adopt|deployed|deploy|learned|learn|utilizing|utilized|leveraged|leveraging|languages?:|skills?:|stack:|proficient\s+in|experienced\s+(?:in|with)|familiar\s+with)\s+(C)(?=$|[\s,;.:)\]]|\/)/gi;
  for (const m of s.matchAll(cCtxRe)) {
    if (m[1] === 'C') return true;
  }
  if (/(?<![A-Za-z0-9-])C\s*(?:,|and|or)\s*(?:C\+\+|Python|Go|Golang|Rust|Java|JavaScript|TypeScript|Ruby|Perl|Assembly|Linux|Unix|SQL|Shell|Bash)(?![A-Za-z0-9])/.test(s)) return true;
  if (/\b(?:C\+\+|C#|Python|Go|Golang|Rust|Java|JavaScript|TypeScript|Ruby|Perl|Assembly)\s*(?:,|and|or|\/)\s*C(?=$|[\s,;.:)\]])/.test(s)) return true;
  // 2. Standalone line or bullet ("C", "- C", "• C", "* C") or delimiter-separated skill list ("C, Python", "Go, C")
  const lines = s.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:[-•*]\s*)?C$/.test(trimmed)) return true;
    if (/(?:^|[,;|•·]\s*|\:\s+|[-•*]\s+)C(?=\s*(?:[,;|•·]|$))/.test(trimmed)) return true;
  }
  return false;
}

const GO_NOUN_SRC = '(?:[A-Z][\\w+#./-]*\\s+)?(?:APIs?|systems?|platforms?|apps?|applications?|stacks?|codebases?|tooling|tools?|CLIs?|SDKs?|librar(?:y|ies)|packages?|workers?|servers?|clients?|pipelines?|daemons?|agents?|gateways?|prox(?:y|ies)|controllers?|operators?|binar(?:y|ies)|projects?|scripts?|experience|developers?|engineers?|services?|microservices?)';
const GO_IDIOM_AHEAD_SRC = '(?!\\s*\\/\\s*[Nn]o\\b|[-\\s]+(?:[Ll]ive|[Ff]orward|[Aa]head|[Gg]etters?|[Nn]o[-\\s][Gg]o|[Dd]ecisions?|[Gg]reen|[Vv]iral|[Pp]ublic)\\b|\\s+[Tt]o[-\\s]+[Mm]arket\\b)';

function mentionsGoLang(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  const s = rawText;
  if (/\bgolang\b/i.test(s)) return true;
  if (/(?<![\w+#-])Go(?:\s+(?:was|is)\s+(?:used|adopted|chosen|selected|introduced|deployed)\b|\s*\/\s*(?!no\b)[A-Za-z]|\s*\(\s*\d)/i.test(s) && /(?<![\w+#-])Go(?![\w+#-])/.test(s)) return true;
  if (/\(\s*Go\s*[,)]/.test(s)) return true;
  // "Go" as a named language: before a software noun, or capitalized mid-sentence. "Go live" and similar idioms never count.
  if (new RegExp(`(?<![\\p{L}\\p{N}+#-])Go(?:-(?:based|powered|written|native|driven)\\b|\\s+(?:${GO_NOUN_SRC})\\b)`, 'u').test(s)) return true;
  if (new RegExp(`(?<![\\p{L}\\p{N}'’-])(?!let(?:'|’)?s\\b)[\\p{Ll}\\p{Lo}][\\p{L}\\p{N}'’-]*[,;:]?\\s+Go(?![\\p{L}\\p{N}+#-])${GO_IDIOM_AHEAD_SRC}`, 'u').test(s)) return true;
  if (/\bgo\b(?=\s+(?:microservices?|backend|developer|engineer|routines?|modules?|services?|code|concurrency|channels?|programming|language))\b/i.test(s)) {
    return true;
  }
  const goCtxRe = /\b(?:using|used|use|in|with|via|wrote|write|written|coded|programmed|built|build|developed|implemented|maintained|adopted|deployed|learned|utilizing|utilized|leveraged|languages?:|skills?:|stack:|proficient\s+in|experienced\s+(?:in|with)|familiar\s+with|shipped|created|designed|delivered|engineered|authored|refactored|optimized|scaled|migrated|chose|picked)\s+(Go)(?![-\s]+(?:live|forward|ahead)\b)(?=$|[\s,;.:)\]]|\/)/gi;
  for (const m of s.matchAll(goCtxRe)) {
    if (m[1] === 'Go') return true;
  }
  if (/\b(?:using|in|with)\s+go(?![-\s]+(?:live|to|forward|ahead)\b)(?=$|[\s,;.:)\]]|\/)/i.test(s)) return true;
  if (/(?<![A-Za-z0-9-])Go\s*(?:,|and|or)\s*(?:Rust|Python|Java|C\+\+|C|TypeScript|JavaScript|Ruby|Kotlin|Scala|Elixir|Terraform|Docker|Kubernetes|Kafka|gRPC|PostgreSQL|Redis|React|Node|SQL|AWS|GCP|Azure)(?![A-Za-z0-9])/.test(s)) return true;
  if (/\b(?:Rust|Python|Java|C\+\+|TypeScript|JavaScript|Ruby|Kotlin|Scala|Elixir|Terraform|Docker|Kubernetes)\s*(?:,|and|or|\/)\s*Go(?=$|[\s,;.:)\]])/.test(s)) return true;
  const lines = s.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:[-•*]\s*)?Go$/.test(trimmed)) return true;
    if (/(?:^|[,;|•·]\s*|\:\s+|[-•*]\s+)Go(?=\s*(?:[,;|•·]|$))/.test(trimmed)) return true;
  }
  return false;
}

function techMatchesText(tech, text) {
  if (typeof tech.customMatch === 'function') return tech.customMatch(text);
  return tech.regex.test(text);
}

const EXP_MOD_SRC = '(?:(?:prior|direct|hands-on|production|practical|professional|commercial|real-world|enterprise|previous|past|actual|formal|work|industry|relevant)\\s+)*';
const EXP_NOUN_SRC = '(?:experience|exposure|background|usage|knowledge|proficiency|familiarity|expertise|skills?)';
const TOOL_NEG_PRED_SRC = '(?:used|adopted|deployed|implemented|supported|required|utilized|chosen|selected|included|installed|enabled|needed|learned|taught|applied|introduced|shipped|released|allowed|permitted|in\\s+use|part\\s+of)';

// Joins two names in one list: "A, B", "A and B", "A & B", "A/B", "A as well as B".
const LIST_JOIN_SRC = '(?:\\s*,\\s*(?:(?:and|or|nor)\\s+)?|\\s*[&/]\\s*|\\s+(?:and|or|nor|plus|as\\s+well\\s+as|along\\s+with)\\s+)';
const NEG_ADVERBS_SRC = '(?:\\s+(?:ever|really|actually|directly|previously|yet|widely|actively|officially|formally|commonly|been|being)){0,3}';
// "was considered but not used", "was rejected", "is not something I used", "(not used)", ": not used"
const OTHER_DENIAL_SRC = `(?:(?:was|were|is|are)\\s+(?:\\w+\\s+){1,2}?but\\s+(?:(?:was|were)\\s+)?(?:not|never)${NEG_ADVERBS_SRC}\\s+${TOOL_NEG_PRED_SRC}\\b|(?:was|were|is|are|remained)\\s+(?:(?:both|all|later|ultimately|eventually)\\s+)?(?:rejected|avoided|excluded|declined|dropped|abandoned|unused|out\\s+of\\s+scope|ruled\\s+out|(?:not|never)\\s+(?:something|among|one\\s+of))\\b|(?:${EXP_NOUN_SRC}\\s*)?[:=]\\s*(?:none|no|zero|n/a)(?=$|[\\s,.)]))`;
// Refusing a tool, or only wanting to learn it, is not experience with it. The verb must govern the tool itself.
const REFUSAL_BEFORE_RE = new RegExp(
  `\\b(?:(?:refus(?:ed|es|ing)|declin(?:ed|es|ing))\\s+to\\s+(?:use|adopt|learn|touch|deploy|support|work\\s+with)|stopped\\s+short\\s+of\\s+(?:using|adopting|deploying)|(?:wants?|wanting|hopes?|hoping|plans?|planning|aims?|keen|eager)\\s+to\\s+(?:learn|study|pick\\s+up)|interested\\s+in\\s+(?:learning|studying)|unused|except(?:\\s+for)?|excluding|(?:instead\\s+of|rather\\s+than)(?:\\s+[\\p{L}-]+){0,5})\\s+(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){0,10}$`,
  'iu'
);
// Only a few fixed denials say nothing about the tool: "no outages using X", "avoiding downtime with X", "never missed an SLA while running X".
// Keep this list short. Any other wording counts as denying X: a wrong denial only asks for the claim's own words, a wrong proof invents a skill.
const OUTCOME_SRC = '(?:(?:unplanned|major|critical|customer|service|production|data)\\s+)?(?:downtime|outages?|interruptions?|disruptions?|errors?|incidents?|failures?|regressions?|defects?|loss(?:es)?(?:\\s+of\\s+(?:data|quality|service))?)';
const USE_VERB_SRC = '(?:using|adopting|introducing|deploying|running|operating|migrating|moving|maintaining|building|supporting|testing|load-testing|hardening|tuning|automating|scaling|managing|upgrading|leading|implementing|configuring)';
const MEANS_SRC = `(?:using|via|through|(?:while|by|after)\\s+${USE_VERB_SRC})(?!\\s+(?:off|away|out)\\b)`;
const UNRELATED_DENIAL_RE = new RegExp(
  `\\b(?:no|zero|without(?:\\s+any)?|not\\s+a\\s+single)\\s+${OUTCOME_SRC}(?=\\s+(?:${MEANS_SRC}|with|on|in|during|across)\\b)`
  + `|\\bavoid(?:ed|ing|s)?\\s+${OUTCOME_SRC}(?=\\s+(?:${MEANS_SRC}|with\\b))`
  + `|\\b(?:no|without)\\s+(?:any\\s+)?(?:extra|additional)\\s+(?:budget|cost|headcount)(?=\\s+${MEANS_SRC})`
  + '|\\bnever\\s+(?:missed|failed|lost|breached|exceeded|broke)\\s+(?:an?|any|the|one|our|its)\\s+(?:[\\p{L}-]+\\s+)?(?:SLAs?|deadlines?|releases?|targets?|milestones?|commitments?|messages?|records?|events?|transactions?)\\b'
  + `(?=\\s+(?:${MEANS_SRC}|with|on|in|during|across)\\b)`
  + '|\\bnever\\s+compromised\\s+on\\b'
  + '|\\b(?:that|which)\\s+(?:was|were)\\s+not\\s+(?:scalable|reliable|maintainable|repeatable|sustainable|stable)\\b'
  + '|\\bother\\s+(?:teams|engineers|vendors|people)\\s+could\\s+not\\s*,(?=\\s+using\\s)'
  + '|\\bwithout\\s+(?:sacrificing|compromising|disrupting|interrupting|degrading|breaking)\\b'
  + '|\\bwithout\\s+(?:rewriting|replacing)\\b(?!.*\\b(?:in|into|to|with|on|using|for)\\s)'
  + '|(?:بدون|دون)\\s+(?:أي\\s+)?(?:توقف|انقطاع|[أا]خطاء|تأخير|خسائر|فقدان|تأثير|[أا]عطال|مشاكل)(?:\\s+\\p{L}+){0,3}?\\s+(?=(?:باستخدام|عبر|بواسطة)\\s)',
  'giu'
);

const CLAUSE_NEGATION_RE = new RegExp(
  `(?:^|[\\s,;:(/])(?:never|not|no|without|non[-\\s]?|neither|nor|avoid|avoids|avoided|avoiding|lacked|lack|lacks|lacking|don't|do\\s+not|didn't|did\\s+not|haven't|have\\s+not|hasn't|has\\s+not|hadn't|had\\s+not|cannot|can't|won't|wouldn't|failed\\s+to|unable\\s+to|not\\s+familiar\\s+with|unfamiliar\\s+with|(?:has|have|had)\\s+(?:not\\s+yet|yet\\s+to)|(?:no|zero|lack(?:s|ed|ing)?)\\s+${EXP_MOD_SRC}${EXP_NOUN_SRC}\\s+(?:with|in|of|using))(?=$|[\\s,;:.)\\]])|(?:^|[\\s،,;:(])(?:لم|لا|لن|ليس|ليست|غير|بدون|دون|عدم|تعذر|فشل)(?=$|[\\s،,;:.)\\]])`,
  'i'
);
const DIRECT_PASSIVE_NEG_AFTER_RE = new RegExp(
  `^\\s*(?:${OTHER_DENIAL_SRC}|[:,(–-]\\s*(?:not|never)${NEG_ADVERBS_SRC}\\s+${TOOL_NEG_PRED_SRC}\\b|(?:was|were|is|are|has|have|had)\\s+(?:not|never|n't)\\b(?:\\s+(?:ever|really|actually|directly|previously|yet|widely|actively|officially|formally|commonly|been|being)){0,3}\\s*(?:${TOOL_NEG_PRED_SRC}\\b|(?=$|[.;!?]))|(?:wasn't|weren't|isn't|aren't|hasn't|haven't|hadn't)\\b(?:\\s+(?:ever|really|actually|directly|previously|yet|widely|actively|officially|formally|commonly|been|being)){0,3}\\s*(?:${TOOL_NEG_PRED_SRC}\\b|(?=$|[.;!?]))|(?:not|never)\\s+${TOOL_NEG_PRED_SRC}\\b)`,
  'iu'
);
const COORD_PASSIVE_NEG_AFTER_RE = new RegExp(
  `^(?:${LIST_JOIN_SRC}[\\p{L}\\p{N}+#.-]+(?:\\s+[\\p{L}\\p{N}+#.-]+)?){1,10}\\s+(?:${OTHER_DENIAL_SRC}|(?:was|were|is|are|has|have|had)\\s+(?:not|never|n't)\\b(?:\\s+(?:ever|really|actually|directly|previously|yet|widely|actively|officially|formally|commonly|been|being)){0,3}\\s*${TOOL_NEG_PRED_SRC}\\b|(?:wasn't|weren't|isn't|aren't|hasn't|haven't|hadn't)\\b(?:\\s+(?:ever|really|actually|directly|previously|yet|widely|actively|officially|formally|commonly|been|being)){0,3}\\s*${TOOL_NEG_PRED_SRC}\\b|(?:not|never)\\s+${TOOL_NEG_PRED_SRC}\\b)`,
  'iu'
);
const PRENOMINAL_NEG_BEFORE_RE = new RegExp(
  `(?:^|[\\s,(])(?:zero|no|lack(?:s|ed|ing)?)\\s+${EXP_MOD_SRC}(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){0,10}$`,
  'iu'
);
const PRENOMINAL_EXP_AFTER_RE = new RegExp(
  `^(?:${LIST_JOIN_SRC}[\\p{L}\\p{N}+#.-]+){0,10}\\s+${EXP_NOUN_SRC}\\b`,
  'iu'
);
const COORD_NEG_BEFORE_RE = new RegExp(
  `(?:^|[\\s,(])(?:neither|nor|never|without|avoided|lacked|lack|lacks|lacking|not)\\s+(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){1,10}$`,
  'iu'
);

function isToolMentionNegated(normClause, matchIdx, matchLen) {
  if (!normClause || matchIdx < 0) return false;
  const suffix = normClause.slice(matchIdx + matchLen).replace(/^\.js\b/i, ''); // "Node" inside "Node.js was not used"
  if (DIRECT_PASSIVE_NEG_AFTER_RE.test(suffix) || COORD_PASSIVE_NEG_AFTER_RE.test(suffix)) {
    return true;
  }
  const prefix = normClause.slice(0, matchIdx);
  // "Zero X.", "unfamiliar with X"
  if (/^\s*(?:[-•*]\s+)?zero\s+$/i.test(prefix) && /^\s*(?:$|[.;!?])/.test(suffix)) return true;
  const ownPreposition = (normClause.slice(matchIdx).match(/^(?:with|in|on|of|to|using)\s+/i) || [''])[0]; // some catalog patterns match "with React"
  if (GAP_BEFORE_RE.test(prefix + ownPreposition) && !isOthersGap(prefix, suffix)) return true;
  // "Avoided downtime with X by staying on Y": X is what was avoided.
  if (/\bavoid(?:ed|ing|s)?\b[^,;]*\bwith\s+(?:an?\s+|the\s+)?$/i.test(prefix) && /^[^,;]*\sby\s/i.test(suffix)) return true;
  // "No downtime by testing alternatives to X", "with the X alternative"
  if (prefix.search(UNRELATED_DENIAL_RE) >= 0 && (/\b(?:alternatives?\s+to|replacements?\s+for|over|but|except|besides|unlike)\s+(?:an?\s+|the\s+)?$/i.test(prefix) || /^\s+(?:alternatives?|replacements?)\b/i.test(suffix))) return true;
  if (PRENOMINAL_NEG_BEFORE_RE.test(prefix) && PRENOMINAL_EXP_AFTER_RE.test(suffix)) {
    return true;
  }
  const cleanPrefix = prefix
    .replace(/\b(?:zero|no|without)[-\s](?:copy|trust|downtime|latency|loss|data\s+loss|errors?|overhead|disruptions?|outages?|incidents?|regressions?)\b(?!\s+(?:or|nor|of|from|by|caused|related|after|before|until|while|experience|exposure|knowledge|background|skills?|training)\b)/gi, ' __TECH__ ')
    .replace(/\bnot\s+(?:only|just|merely)\b/gi, ' __ALSO__ ')
    .replace(UNRELATED_DENIAL_RE, ' __OTHER__ ');
  if (REFUSAL_BEFORE_RE.test(cleanPrefix)) return true;
  if (COORD_NEG_BEFORE_RE.test(cleanPrefix)) {
    return true;
  }
  return CLAUSE_NEGATION_RE.test(cleanPrefix);
}

const C_TOKEN_RE = /(?<![\p{L}\p{N}+#-])C(?![\p{L}\p{N}+#]|-(?!(?:based|powered|written|native|driven)\b))/gu;
const GO_TOKEN_RE = new RegExp(`(?<![\\p{L}\\p{N}+#-])(?:[Gg]olang|GOLANG|Go|GO|go)(?![\\p{L}\\p{N}+#]|-(?!(?:based|powered|written|native|driven)\\b))${GO_IDIOM_AHEAD_SRC}`, 'gu');
// Lowercase "go" is usually the verb; it names the language only next to an experience noun or a passive about use.
const LOWERCASE_GO_LANGUAGE_RE = new RegExp(`^go\\s+(?:${EXP_NOUN_SRC}\\b|(?:was|were|is|are)(?:\\s+(?:not|never)|n't)\\s+(?:\\w+\\s+)?${TOOL_NEG_PRED_SRC}\\b)`);

/** Locates C or Go as a language name and splits the mentions by polarity. */
function languageMentions(name, clause) {
  const norm = String(clause || '').replace(/[\u2018\u2019\u02BC]/g, "'");
  const strict = name === 'c' ? mentionsStandaloneC(norm) : mentionsGoLang(norm);
  const hay = name === 'c' ? maskNonLanguageC(norm) : norm;
  const hits = [...hay.matchAll(name === 'c' ? C_TOKEN_RE : GO_TOKEN_RE)]
    .filter(m => strict || m[0] !== 'go' || LOWERCASE_GO_LANGUAGE_RE.test(norm.slice(m.index)));
  const negated = hits.filter(m => isToolMentionNegated(norm, m.index, m[0].length)).length;
  return { strict, positive: hits.length - negated, negated };
}

/** True when the clause itself supports a C or Go skill: a recognizable mention that is not negated. */
function provesLanguageInClause(name, clause) {
  const { strict, positive } = languageMentions(name, clause);
  return strict && positive > 0;
}

/** True when the clause only names C or Go to deny it, even in wording too loose to prove the skill. */
function isLanguageNegatedInClause(name, clause) {
  const { positive, negated } = languageMentions(name, clause);
  return negated > 0 && positive === 0;
}

function isToolNegatedInClause(tech, clause) {
  if (tech.name === 'c' || tech.name === 'go') return isLanguageNegatedInClause(tech.name, clause);
  if (!clause || !techMatchesText(tech, clause)) return false;
  const normClause = String(clause).replace(/[\u2018\u2019\u02BC]/g, "'");
  const flags = tech.regex.flags.includes('g') ? tech.regex.flags : `${tech.regex.flags}g`;
  const locateRe = new RegExp(tech.regex.source, flags);
  let matched = false;
  let m;
  while ((m = locateRe.exec(normClause)) !== null) {
    matched = true;
    if (!isToolMentionNegated(normClause, m.index, m[0].length)) {
      return false;
    }
  }
  return matched;
}

// Names people use for the same tool. A denial under one name covers a tag under another.
const TOOL_NAME_GROUPS = [
  ['acca', 'chartered certified accountant'],
  ['javascript', 'js'], ['typescript', 'ts'], ['node.js', 'nodejs', 'node'], ['react.js', 'reactjs', 'react'], ['next.js', 'nextjs', 'next'], ['vue.js', 'vuejs', 'vue'],
  ['kubernetes', 'k8s'], ['postgresql', 'postgres', 'psql'], ['mongodb', 'mongo'], ['elasticsearch', 'elastic'], ['spark', 'pyspark'], ['ci/cd', 'cicd'], ['microsoft excel', 'ms excel', 'excel'], ['power bi', 'powerbi'], ['c#', 'csharp', '.net', 'dotnet'], ['c++', 'cpp']
];
// These are also everyday words, so they name the tool only when capitalized.
const EVERYDAY_TOOL_WORDS = new Set(['node', 'react', 'excel', 'vue', 'spark', 'beam', 'oracle', 'rust', 'ruby', 'swift', 'chef', 'puppet', 'helm', 'slack', 'notion', 'spring', 'next', 'elastic', 'express', 'flask', 'shell', 'access', 'word', 'assembly', 'dart', 'storm', 'teams', 'outlook', 'git']);

/** Counts how often the clauses name the tool, under any of its names, as used and as denied. */
function countToolMentions(tool, clauses) {
  const low = String(tool || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const count = { used: 0, denied: 0 };
  if (!low || low === 'c' || low === 'go' || low === 'golang') return count;
  const names = [...new Set([low, ...(TOOL_NAME_GROUPS.find(g => g.includes(low)) || [])])].sort((a, b) => b.length - a.length);
  const re = new RegExp(`(?<![\\p{L}\\p{N}+#.-])(?:${names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}+#])`, 'giu');
  for (const clause of clauses) {
    const norm = String(clause || '').replace(/[\u2018\u2019\u02BC]/g, "'");
    for (const m of norm.matchAll(re)) {
      if (EVERYDAY_TOOL_WORDS.has(m[0])) continue;
      count[isToolMentionNegated(norm, m.index, m[0].length) ? 'denied' : 'used']++;
    }
  }
  return count;
}

/** True when the clauses name the tool and every mention is a denial. */
function isToolOnlyDenied(tool, clauses) {
  const { used, denied } = countToolMentions(tool, clauses);
  return denied > 0 && used === 0;
}

const DIRECT_DENIAL_BEFORE_RE = new RegExp(
  `(?:\\b(?:never|not|no|without|cannot)|n't)\\s+(?:(?:any|ever|yet|use|used|using|touch|touched|work|worked|working|with|in|on|adopt|adopted|deploy|deployed|learn|learned|know|knew|have|had|write|written|wrote)\\s+){0,4}(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){0,5}$`,
  'iu'
);

const USE_DENIAL_BEFORE_RE = new RegExp(
  `(?:\\b(?:never|not|without|cannot)|n't)\\s+(?:(?:ever|yet|actually|really)\\s+)?(?:us(?:e|ed|ing)|touch(?:ed|ing)?|work(?:ed|ing)?\\s+with|adopt(?:ed|ing)?|deploy(?:ed|ing)?|learn(?:ed|ing|t)?|wr(?:ite|iting|itten|ote))\\s+(?:any\\s+)?(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){0,5}$`,
  'iu'
);
const USE_DENIAL_AFTER_RE = /^\s+(?:(?:was|were|is|are|has|have|had)\s+(?:not|never)|(?:was|were|is|are|has|have|had)n't)\s+(?:(?:ever|been|actually)\s+)*(?:used|adopted|deployed|learned|learnt|touched)\b/i;
const EXPERIENCE_SRC = '(?:experience|knowledge|exposure|skills?|background|training|familiarity|expertise|proficiency|understanding)';
const DEPTH_SRC = '(?:(?:any|prior|previous|hands-on|real|formal|direct|professional|commercial|practical|working|much|or)\\s+)*';
// The denial is about the name itself: "no SQL", not "no SQL errors"
const PHRASE_ENDS_RE = /^\s*(?:$|[.,;:!?)]|(?:or|and|nor|but|at|in|on|for|here|there|yet|before|because|since|as|when|while|during|professionally|directly|personally|daily)\b)/i;
// "no hands-on SQL experience", "lacked SQL skills"
const EXPERIENCE_AFTER_RE = new RegExp(`^\\s+${DEPTH_SRC}(?:${EXPERIENCE_SRC}|work(?=\\s*(?:$|[.,;])))\\b`, 'i');
const EXPERIENCE_DENIAL_BEFORE_RE = new RegExp(`\\b(?:no|not|without|never\\s+had|zero|little|lack(?:s|ed|ing)?)\\s+${DEPTH_SRC}(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){0,5}$`, 'iu');
// "no experience with SQL", "not familiar with SQL", "have yet to use SQL"
const GAP_BEFORE_RE = new RegExp(
  `(?:\\b(?:no|not|without|never\\s+had|zero|little|lack(?:s|ed|ing)?|(?:not|n't)\\s+have)\\s+${DEPTH_SRC}${EXPERIENCE_SRC}(?:\\s+or\\s+${EXPERIENCE_SRC})?\\s+(?:with|in|of|on|to|using)|(?:(?:\\bnot|n't)\\s+(?:(?!just|only|merely|simply)\\p{L}+\\s+)?(?:familiar|proficient|experienced|skilled|trained|comfortable|fluent|certified)|\\bunfamiliar|\\binexperienced|\\buntrained)\\s+(?:with|in|on|using)|\\byet\\s+to\\s+(?:use|learn|try|touch|work\\s+with))\\s+(?:any\\s+)?(?:[\\p{L}\\p{N}+#.-]+${LIST_JOIN_SRC}){0,5}$`,
  'iu'
);
// The gap belongs to somebody else: "trained analysts who had never used SQL", "staff with no SQL experience"
const OTHERS_BEFORE_RE = /\b(?:who|whose)\b[^,;]*$|\b(?:staff|teams?|people|engineers|analysts|agents|users|clients|customers|colleagues|students|juniors|graduates|hires|starters|members|developers|managers|employees|interns|trainees|beginners)\s+(?:with|without|had|lacking)\b[^,;]*$/i;

const PEOPLE_GAP_RE = /\b(?:staff|teams?|people|engineers|analysts|agents|users|clients|customers|colleagues|students|juniors|graduates|hires|starters|members|developers|managers|employees|interns|trainees|beginners)\s+(?:lacked|lacks?|(?:was|were|is|are)\s+(?:not|un\p{L}+|new)|not|unfamiliar|untrained|new\s+to)\b/iu;
const TAUGHT_SRC = '(?:trained|taught|mentored|coached|onboarded|upskilled|guided)';

function isOthersGap(before, after) {
  if (OTHERS_BEFORE_RE.test(before)) return true;
  // "Trained users unfamiliar with SQL", "The team lacked SQL skills, so I taught it"
  return PEOPLE_GAP_RE.test(before) && (new RegExp(`\\b${TAUGHT_SRC}\\b`, 'i').test(before) || new RegExp(`,\\s*so\\s+(?:I\\s+|we\\s+)?(?:${TAUGHT_SRC}|ran|built|led|wrote)\\b`, 'i').test(after));
}

function deniesName(before, after, isTag) {
  if (isOthersGap(before, after)) return false;
  if (USE_DENIAL_AFTER_RE.test(after) || (isTag && DIRECT_PASSIVE_NEG_AFTER_RE.test(after))) return true;
  if (EXPERIENCE_AFTER_RE.test(after) && PHRASE_ENDS_RE.test(after.replace(EXPERIENCE_AFTER_RE, ''))) {
    return EXPERIENCE_DENIAL_BEFORE_RE.test(before) || DIRECT_DENIAL_BEFORE_RE.test(before);
  }
  if (/^\s*(?:$|[.;!?])/.test(after) && /(?:^\s*(?:no|zero)|\bavoid(?:ed|ing|s)?)\s+$/i.test(before)) return true;
  if (!PHRASE_ENDS_RE.test(after)) return false;
  return GAP_BEFORE_RE.test(before) || (isTag ? DIRECT_DENIAL_BEFORE_RE : USE_DENIAL_BEFORE_RE).test(before);
}

/**
 * Names the claims deny outright, whether or not the tool catalog knows them. A tag is already said to be a
 * tool; a name found only in the text needs a verb of use or an experience word ("no SLA breaches" is not one).
 */
function namesDeniedIn(clauses, tags) {
  const tagged = new Set(tags.map(t => String(t).trim().toLowerCase()));
  const names = new Set();
  const norm = clauses.map(c => String(c || '').replace(/[\u2018\u2019\u02BC]/g, "'"));
  const scan = (clause, re, isTag) => {
    for (const m of clause.matchAll(re)) {
      if (deniesName(clause.slice(0, m.index), clause.slice(m.index + m[0].length), isTag)) names.add(m[0]);
    }
  };
  for (const clause of norm) {
    scan(clause, /(?<![\p{L}\p{N}+#.-])\p{Lu}[\p{L}\p{N}+#.]*[\p{L}\p{N}+#]/gu, false);
    for (const tag of tagged) {
      if (tag) scan(clause, new RegExp(`(?<![\\p{L}\\p{N}+#.-])${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}+#])`, 'giu'), true);
    }
  }
  return [...names].filter(n => isToolOnlyDenied(n, clauses));
}

// Lengths are bounded and "/" only joins, so matching stays linear
const NAME_SRC = '(?:\\p{Lu}[\\p{L}\\p{N}+#.-]{0,30}|\\p{Ll}{1,2}\\p{Lu}[\\p{L}\\p{N}]{0,30})(?:\\s(?:\\p{Lu}[\\p{L}\\p{N}+#.-]{0,30}|v?\\d{1,5})){0,3}';
const NAME_LIST_SRC = `(${NAME_SRC}(?:${LIST_JOIN_SRC}${NAME_SRC}){0,6}(?![\\p{L}\\p{N}]))`;
const SKILL_NOUN_SRC = '(?:skills?|experience|knowledge|expertise|background|proficiency)';
// Wording that states a skill of the candidate: "expert in X", "strong X skills", "a X specialist"
const SKILL_STATEMENT_RES = [
  `(?<!\\p{L})(?:[Ee]xpert(?:ise)?|[Pp]roficien(?:t|cy)|[Ss]killed|[Ss]kills?|[Ee]xperienced?|[Vv]ersed|[Kk]nowledge|[Bb]ackground|[Ss]peciali(?:st|[sz]ed|[sz]ing)|[Cc]ompetent|[Aa]dept|[Mm]astery|[Cc]ommand)\\s+(?:in|with|of|on|using)\\s+(?:(?:the|both|advanced)\\s+)?${NAME_LIST_SRC}`,
  `(?<!\\p{L})(?:[Ss]trong|[Aa]dvanced|[Ss]olid|[Dd]eep|[Ee]xcellent|[Ee]xpert|[Ee]xtensive|[Pp]roven|[Hh]ands-on|[Ww]orking|[Ii]n-depth|[Gg]ood|[Mm]y|years?\\s+of|have|bring|offer)\\s+${NAME_LIST_SRC}\\s+${SKILL_NOUN_SRC}(?!\\p{L})`,
  `(?<!\\p{L})an?\\s+${NAME_LIST_SRC}\\s+(?:expert|specialist)(?!\\p{L})`
].map(src => new RegExp(src, 'gu'));
const CREDENTIAL_STATEMENT_RES = [
  `(?<!\\p{L})(?:[Cc]ertified(?:\\s+(?:in|as\\s+an?))?|[Cc]hartered)\\s+${NAME_LIST_SRC}`,
  `(?<![\\p{L}\\p{N}+#.-])${NAME_SRC.replace(/^/, '(')})(?:\\s|-)(?:certified|certification)(?!\\p{L})`,
  '(?<![\\p{L}\\p{N}+#.-])(\\p{Lu}\\p{L}{0,10}[\\p{Lu}\\p{N}][\\p{L}\\p{N}]{0,10}|\\p{Lu}[\\p{L}\\p{N}]{1,30}(?=-))[\\s-]Certified(?!\\p{L})'
].map(src => new RegExp(src, 'gu'));
// About the employer or the future, not a statement of what the candidate has
const NOT_ABOUT_CANDIDATE_RE = /\b(?:your?|role|position|posting|vacancy|needs?|requires?|required|seeking|looking|learn|gain|build(?:ing)?|develop(?:ing)?|grow(?:ing)?|interest(?:ed)?|keen|eager|hope|plan|goal|aim|pursuing|studying)\b(?!.*\b(?:I|my)\b)/i;
// Someone else's skill: "Globex has strong Retail experience", "Hired a Linux specialist"
const OTHERS_SKILL_RE = /\b(?:its|their|they|whose|hired|recruited|trained|mentored|coached|interviewed|onboarded|alongside|my\s+(?:manager|boss|colleagues?|mentor|team)|(?:work(?:ed|ing)?|partner(?:ed|ing)?)\s+with|reported\s+to)\b(?!.*\b(?:I|my)\b)|\b(?:managed|supervised|led)\s+$|^(?:the|this|our)\s+(?:company|team|firm|business|client|department|organi[sz]ation)\b/i;
const NAMED_SUBJECT_RE = /^(\p{Lu}[\p{L}\p{N}&.'-]{0,30}(?:\s\p{Lu}[\p{L}\p{N}&.'-]{0,30}){0,3})\s+(?:has|is|offers|brings|provides|delivers)\s/u;
const HUMAN_LANGUAGES = new Set(['english', 'arabic', 'french', 'german', 'spanish', 'japanese', 'mandarin', 'chinese', 'korean', 'russian', 'hindi', 'urdu', 'turkish', 'italian', 'portuguese', 'dutch', 'polish', 'swedish', 'persian', 'farsi', 'hebrew']);
const GENERIC_NAME_RE = /^(?:I|A|The|My|communication|leadership|management|teamwork|interpersonal|analytical|organi[sz]ational|time|people|negotiation|presentation|problem|solving|critical|thinking|decision|making|planning|coaching|writing|written|verbal|oral|b2[bcg]|q[1-4]|customer|service|saudi|arabia|ksa|gcc|mena|gulf|middle|east)$/i;

// "Certified Professional" alone names no credential
const GENERIC_CREDENTIAL_RE = /^(?:associate|professional|specialist|expert|practitioner|trainer|engineer|administrator|architect|developer|manager|accountant|analyst|auditor|consultant|instructor|technician|master)$/i;
const SENIORITY_RE = /^(?:senior|junior|lead|principal|experienced|qualified|fully|also|now|as|am|i|a)$/i;
// Before "Certified" these name another credential; any other word ("Dedicated") only describes the person
// Not held yet: "PMP (in progress)", "PMP Exam Prep", "Scrum Master Training"
const UNEARNED_RE = /\b(?:in[\s-]progress|ongoing|pending|scheduled|towards?|not\s+yet|pursuing|studying|expected|planned|prep(?:aration|aratory)?|contact\s+hours|boot\s?camp|workshop|webinar|intro(?:duction)?\s+to)\b|\b(?:training|course|class|exam(?:ination)?|candidate)(?:\s+(?:course|class|program(?:me)?|completion|completed|passed|\d{4}))*\s*(?:$|[(),;:–—-])/i;
const EARNED_RE = /\b(?:certified|earned|obtained|achieved|received|became|awarded|holds?|passed)\b/i;
// The course is the certificate: "First Aid Training", "BLS Course"
const COURSE_CERTIFICATE_RE = /^(?!.*\b(?:towards?|not\s+yet)\b).*\b(?:BLS|ACLS|PALS|CPR|AED|First\s+Aid|TEFL|TESOL|CELTA|OSHA|IOSH|HACCP|(?:food|fire)\s+(?:safety|hygiene)|(?:basic|advanced\s+cardiac|pediatric\s+advanced)\s+life\s+support)\b(?!.*\b(?:in[\s-]progress|ongoing|pending|scheduled|towards?|not\s+yet|expected|planned|prep|candidate|exam)\b)/i;
const isUnearned = r => UNEARNED_RE.test(r.name) && !COURSE_CERTIFICATE_RE.test(r.name) && !(r.isClaim && EARNED_RE.test(r.name));
const VENDOR_RE = /^(?:cisco|microsoft|azure|oracle|google|amazon|aws|juniper|huawei|aruba|avaya|fortinet|vmware|sap|salesforce|hubspot|comptia|ibm|adobe|apple|kubernetes)$/i;
const RANK_RE = /^(?:advanced|elite|master|board|fellow|expert|associate|professional|specialist|scrum|agile|safe|lean|sigma|belt|hat)$/i;
const isOtherCredential = w => VENDOR_RE.test(w) || RANK_RE.test(w);
// A country or an awarding body before a credential: "US Certified Public Accountant", "APICS CPIM certified"
const BODY_RE = /^(?:US|USA|UK|UAE|KSA|EU|GCC|ISACA|PMI|APICS|ASCM|SHRM|AICPA|CIMA|IIA|ISC2|ASQ|HRCI|CIPD|CIPS)$/;
// A step on the way to a qualification: "CFA Level I" and "ACCA Diploma" do not back the full title
const PARTIAL_CREDENTIAL_RE = /\b(?:levels?|diploma|certificate\s+(?:in|of)|membership|student|candidate|affiliate|part|stage|module|course|training|prep(?:aration)?|foundations?|inter(?:mediate)?|knowledge|(?:in\s+progress))\b/i;
const FULL_TITLE_RE = /^(?:CA|CFA|ACCA|CPA|CMA|ACA|CFP|CIA|CISA|CISM|CISSP|PMP|CCNA|CCNP|CSM)$/;
// "Dedicated", "Bilingual": an adjective, not the name of a vendor
const ADJECTIVE_RE = /(?:ed|ing|ive|al|ent|ant|ous|ful|ic|ble|ate|driven|oriented)$/;
// "PRINCE2-certified Practitioner" names a level, "PRINCE2-certified Project Manager" a job
const LEVEL_RE = /^(?:practitioner|diploma|expert|fellow|chartered)$/i;
const splitCapitals = value => String(value || '').replace(/(?<=\p{Ll}{2})(?=\p{Lu}\p{Ll})/gu, ' '); // ScrumMaster
const wordsOf = value => splitCapitals(value).toLowerCase().split(/[^\p{L}\p{N}+#.]+/u).map(w => w.replace(/\.+$/, '')).filter(Boolean);

/**
 * Reads the credential written around "Certified" or "Chartered": its wording, and
 * the words after it that one record backs. "Cisco Certified Network Associate" is backed by that name or by
 * CCNA, never by another Cisco record: the issuer only backs the words before "Certified".
 */
function credentialRecord(text, at, credentials) {
  const word = (text.slice(at).match(/^\p{L}+/u) || [''])[0];
  const left = splitCapitals((text.slice(Math.max(0, at - 90), at).match(/(?:(?<!\S)\p{Lu}[\p{L}\p{N}+#.-]*[\s-]){1,5}$/u) || [''])[0]).trim().replace(/-$/, '').split(/\s+/).filter(Boolean);
  const rest = text.slice(at + word.length, at + 150);
  const run = splitCapitals((rest.match(/^(?:\s(?:\p{Lu}[\p{L}\p{N}+#-]*|in|of|and|for|the|&)(?![\p{L}\p{N}]))*/u) || [''])[0]).trim().split(/\s+/).filter(Boolean);
  const isName = w => /^\p{Lu}/u.test(w);
  const titles = new Set(wordsOf(credentials.titles));
  const isKnownBeside = w => SENIORITY_RE.test(w) || titles.has(w.toLowerCase());
  const isBeside = w => isKnownBeside(w) || !isOtherCredential(w);
  const isGeneric = right => right.every(w => GENERIC_CREDENTIAL_RE.test(w) || w === 'Certified');
  // "Certified Scrum Master and PMP": the name may end before a joining word; "Associate in Project Management" may not
  const rights = [run.filter(isName), ...run.map((w, k) => {
    const cut = isName(w) ? [] : run.slice(0, k).filter(isName);
    return isGeneric(cut) && !/^(?:and|&)$/.test(w) ? [] : cut;
  }).reverse()].filter(r => r.length > 0);
  const full = run.filter(isName);
  const shortName = wordsOf((rest.match(/^[^().,;]{0,120}\(([^()]{2,12})\)/) || ['', ''])[1]).join('');

  const isBacked = (record, right) => {
    const name = wordsOf(record.name);
    // Only what stands before "Certified" in the name, or the issuer, may stand before it in the text
    const certifiedAt = name.findIndex(w => /^(?:certified|chartered)$/.test(w));
    const nameAndIssuer = new Set([...(certifiedAt < 0 ? name : name.slice(0, certifiedAt)), ...wordsOf(record.issuer)]);
    const isPartial = PARTIAL_CREDENTIAL_RE.test(record.name) && !PARTIAL_CREDENTIAL_RE.test(rest);
    const bareName = wordsOf(String(record.name || '').replace(/\([^)]*\)/g, ' '));
    const nameInitials = bareName.filter(w => !/^(?:in|of|and|for|the)$/.test(w)).map(w => w[0]).join('');
    const isNamed = w => wordsOf(w).every(part => nameAndIssuer.has(part));
    // "Juniper Certified Network Associate" is not the Cisco one: a name with a word before "Certified" needs that word or none
    const isStrict = right => (isGeneric(right) && bareName.join(' ') !== [word, ...right].join(' ').toLowerCase()) || certifiedAt > 0;
    const isAcronymOf = words => {
      // The letter before CA is a grade: Associate or Fellow
      if (!isPartial && /^chartered accountant$/i.test(words.join(' ')) && /^(?:ca|aca|fca)$/.test(bareName.join(' '))) return true;
      const initials = words.map(w => w[0]).join('').toLowerCase();
      return !isPartial && initials.length > 2 && (name.includes(initials) || (/^chartered certified accountant$/i.test(words.join(' ')) && name.includes('acca')));
    };
    if (right.every(w => name.includes(w.toLowerCase())) && (name.includes(word.toLowerCase()) || (!isGeneric(right) && certifiedAt < 0)) && left.every(w => isNamed(w) || isBeside(w))
      && (!isStrict(right) || left.length === 0 || isNamed(left[left.length - 1]) || left.every(w => isKnownBeside(w) || ((!isGeneric(right) || word === 'Chartered') && ADJECTIVE_RE.test(w) && isBeside(w))))) return true;
    // "PRINCE2 Certified Practitioner" for PRINCE2 Practitioner
    if (left.some((_, k) => wordsOf([...left.slice(k), ...right].join(' ')).join(' ') === name.join(' '))) return true;
    if (left.some((_, k) => left.slice(0, k).every(isBeside) && isAcronymOf([...left.slice(k), word, ...right]))) return true;
    if (left.every(isBeside) && (isAcronymOf([word, ...right]) || isAcronymOf(right))) return true;
    // "SHRM Certified Professional" for SHRM-CP
    if (left.length > 0 && name.includes(left[left.length - 1].toLowerCase()) && name.includes([word, ...right].map(w => w[0]).join('').toLowerCase())) return true;
    // "PMI Agile Certified Practitioner (PMI-ACP)" for PMI-ACP
    const initials = [...left, word, ...right].map(w => w[0]).join('').toLowerCase();
    if (shortName && shortName === wordsOf(record.name).join('') && initials.length !== shortName.length
      && new RegExp([...initials].map(ch => ch.replace(/[^\p{L}\p{N}]/gu, '')).join('.*'), 'u').test(shortName)) return true;
    // What stands before the word is the credential, and a job title follows
    return left.some((_, k) => {
      const stated = wordsOf(left.slice(k).join(' '));
      if (stated.join(' ') === name.join(' ') || (stated.length === 1 && stated[0].length > 2 && (stated[0] === nameInitials || (stated[0] === 'acca' && /chartered certified accountant/i.test(record.name)) || String(record.name || '').toLowerCase().includes('(' + stated[0] + ')')))) return true;
      const isTitleAfter = full.every(w => titles.has(w.toLowerCase()));
      // CCNA in "CCNA Security" and in "Cisco CCNA"
      const nameAt = stated.length === 1 ? name.indexOf(stated[0]) : 0;
      const opensName = nameAt >= 0 && stated.join(' ') === name.slice(nameAt, nameAt + stated.length).join(' ') && !/^(?:certified|chartered)$/.test(name[nameAt + stated.length] || '');
      if (opensName && /^[A-Z]{3,}\d?$/.test(left[k]) && word !== 'Chartered' && (isTitleAfter || (word !== 'Certified' && !full.some(w => LEVEL_RE.test(w) && !name.includes(w.toLowerCase()))))
        && !(isPartial && FULL_TITLE_RE.test(left[k]))) return true;
      return isTitleAfter && word === 'certified' && stated.every(w => nameAndIssuer.has(w));
    });
  };
  const backed = (rights.length > 0 ? rights : [[]]).find(right => credentials.records.some(r => isBacked(r, right)));
  return { backed, wording: [...left, word, ...(rights[rights.length - 1] || [])].join(' ').replace(/[.-]+(?=\s|$)/g, '') };
}

/** Names the text states as a skill or a credential of the candidate. */
function statedNames(clauses, patterns, candidateName, credentials) {
  const names = new Set();
  for (const clause of clauses) {
    const norm = String(clause || '').replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u00AE\u2122]/g, '');
    const subject = (norm.match(NAMED_SUBJECT_RE) || [])[1];
    const held = credentials && { ...credentials, records: credentials.records.filter(r => !isUnearned(r) || UNEARNED_RE.test(norm)) };
    if (subject && !/^(?:I|He|She)$/.test(subject) && !String(candidateName || '').toLowerCase().includes(subject.toLowerCase())) continue;
    for (const re of patterns) {
      for (const m of norm.matchAll(re)) {
        const before = norm.slice(0, m.index);
        const at = m.index + m[0].indexOf(m[1]);
        if (NOT_ABOUT_CANDIDATE_RE.test(before) || OTHERS_SKILL_RE.test(before) || isToolMentionNegated(norm, at, m[1].length)) continue;
        const parts = m[1].split(new RegExp(LIST_JOIN_SRC, 'u')).map(part => part.replace(/[.-]+$/, ''));
        if (credentials) {
          if (/^(?:Pursuing|Studying)\s/.test(m[1])) continue;
          if (/^(?:certified|chartered)/i.test(m[0])) {
            const { backed, wording } = credentialRecord(norm, m.index, held);
            if (!backed) names.add(wording);
            // "Certified Scrum Master, Project Manager": the rest may be a title or a skill
            else parts.slice(1).filter(name => !name.split(/\s+/).every(w => backed.includes(w)) && !isNameRecorded(name, credentials.recorded())).forEach(name => names.add(name));
          } else {
            // "US Certified Public Accountant": judged as a whole by the first pattern
            const certifiedAt = m.index + m[0].length - 'Certified'.length;
            if (BODY_RE.test(m[1]) && m[0].endsWith('Certified') && credentialRecord(norm, certifiedAt, held).backed) continue;
            // "APICS CPIM certified" for CPIM, "A NEBOSH-certified" for NEBOSH, "Dedicated HubSpot-certified" for HubSpot
            const words = m[1].split(/\s+/);
            const startsFor = r => words.map((w, k) => k).filter(k => k > 0 && words.slice(0, k).every(w => BODY_RE.test(w) || wordsOf(`${r.name} ${r.issuer}`).includes(w.toLowerCase()) || SENIORITY_RE.test(w) || (/\p{Ll}/u.test(w) && !isOtherCredential(w))));
            const isRestOf = r => startsFor(r).some(k => {
              const isDistinct = /^[A-Z][A-Z\d-]+$|\p{Ll}\p{Lu}/u.test(words[k]) || VENDOR_RE.test(words[k]);
              const stated = wordsOf(words.slice(k).join(' ')).join(' ');
              return (isDistinct && isNameRecorded(words.slice(k).join(' '), `${r.name} ${r.issuer}`, true)) || (words.length - k > 1 && `${wordsOf(r.name).join(' ')} `.startsWith(`${stated} `));
            });
            const isFullTitleOf = r => words.some(w => FULL_TITLE_RE.test(w)) && PARTIAL_CREDENTIAL_RE.test(r.name) && !PARTIAL_CREDENTIAL_RE.test(norm);
            if (!held.records.some(r => !isFullTitleOf(r) && (isNameRecorded(m[1], `${r.name} ${r.issuer}`, true) || isRestOf(r)))) names.add(parts.join(', '));
          }
          continue;
        }
        parts.forEach(name => names.add(name));
      }
    }
  }
  return [...names].filter(Boolean);
}

/** True when each word of the name, or another name of the same tool, stands in the recorded text. */
function isNameRecorded(name, recorded, isCredential = false) {
  const has = word => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu').test(recorded);
  const aliases = TOOL_NAME_GROUPS.find(g => g.includes(name.toLowerCase())) || [];
  if (has(name) || aliases.some(has)) return true;
  // "Quality Assurance" and "QA", "Certified Scrum Master" and "CSM"
  const initials = name.split(/[\s-]+/).map(w => w[0]).join('').toUpperCase();
  if (initials.length > 1 && new RegExp(`(?<![\\p{L}\\p{N}])C?${initials.replace(/[^\p{L}\p{N}]/gu, '')}s?(?![\\p{L}\\p{N}])`, 'u').test(recorded)) return true;
  if (/^[A-Z]{2,5}$/.test(name) && new RegExp(`(?<![\\p{L}\\p{N}])${[...name].map(ch => `${ch}[a-z]{2,20}`).join('[\\s-](?:(?:of|and|for|in)\\s)?')}`, name.length > 2 ? 'iu' : 'u').test(isCredential ? splitCapitals(recorded) : recorded)) return true;
  // SHRM-CP does not record SHRM-SCP: a credential needs its whole words
  if (isCredential) {
    const words = new Set(wordsOf(recorded));
    return wordsOf(name).every(w => words.has(w));
  }
  // "Modelling" is recorded by "model", "Scrum Master" by both words
  return name.split(/\s+/).filter(w => !GENERIC_NAME_RE.test(w)).every(w => has(w.length > 6 ? w.slice(0, -3) : w));
}

function splitIntegrityClauses(text) {
  if (!text || typeof text !== 'string') return [];
  const sentences = splitSentences(text);
  const clauses = [];
  for (const sent of sentences) {
    const subParts = sent.split(/\s*(?:;|—|,\s+(?:but|however|while|although|whereas|yet)\s+|\s+(?:ولكن|لكن|بينما)\s+)\s*/i);
    for (const part of subParts) {
      const trimmed = part.trim();
      if (trimmed) clauses.push(trimmed);
    }
  }
  return clauses;
}

/**
 * Finer clause splitter used only for polarity-subject-metric binding so
 * compound sentences joined by "and" / "," / "while" / "whereas" cannot swap
 * subjects and directions (e.g. "Revenue rose 10% and costs fell 20%.").
 */
function splitPolarityClauses(text) {
  if (!text || typeof text !== 'string') return [];
  const sentences = splitSentences(text);
  const clauses = [];
  for (const sent of sentences) {
    const subParts = sent.split(/(?<!\d),(?!\d)|;|—|(?<![ \t])[ \t]+(?:and|but|however|while|although|whereas|yet|ولكن|لكن|بينما)[ \t]+/i);
    for (const part of subParts) {
      const trimmed = part.trim();
      if (trimmed) clauses.push(trimmed);
    }
  }
  return clauses;
}

function extractClauseMetricTokens(clause) {
  const clean = normalizeArabicForComparison(String(clause || ''))
    .replace(/\[(?:\s*CONFIRM\b[^\]\n]{0,80}|[A-Za-z][A-Za-z0-9_-]*-\d[A-Za-z0-9_-]*)\]/gi, ' ')
    .toLowerCase();
  const out = [];
  for (const m of clean.matchAll(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)[ \t]*(%|percent\b|\$|milliseconds?\b|msecs?\b|ms\b|seconds?\b|secs?\b|s\b|k\b|m\b|b\b)?/gi)) {
    if (/^(19|20)\d{2}$/.test(m[1])) continue;
    const rawNum = m[1].replace(/,/g, '');
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'percent' || unit === '%') {
      out.push(`${rawNum}%`);
    } else if (/^(?:milliseconds?|msecs?|ms)$/.test(unit)) {
      out.push(`${Number(rawNum)}ms`);
    } else if (/^(?:seconds?|secs?|s)$/.test(unit)) {
      out.push(`${Number((Number(rawNum) * 1000).toFixed(4))}ms`);
    } else {
      out.push(`${rawNum}${unit}`);
    }
  }
  return out.sort().join('|');
}

function isClauseNegated(clause) {
  return CLAUSE_NEGATION_RE.test(clause);
}

const INTEGRITY_ASSIST_RE = /\b(?:helped|assisted(?:\s+with|\s+in)?|supported|contributed(?:\s+to)?|participated(?:\s+in)?|co-led|co-authored|co-built|co-created|co-designed|co-owned|shadowed|observed|collaborated(?:\s+on|\s+with)?|worked\s+alongside|part\s+of\s+(?:a|the)\s+team|member\s+of\s+(?:a|the)\s+team|under\s+(?:the\s+)?(?:guidance|supervision)\s+of)\b|(?:ساعدت\s+في|ساعدت\s+على|ساعد\s+في|ساهمت\s+في|ساهم\s+في|شاركت\s+في|شارك\s+في|دعمت|تعاونت\s+مع|عملت\s+ضمن\s+فريق)/i;

const INTEGRITY_POS_DIR_RE = /\b(?:increased|grew|raised|boosted|expanded|doubled|tripled|rose|accelerated|worsened|spiked|jumped|surged|elevated|inflated|higher)\b|(?:زاد|زادت|ارتفع|ارتفعت|رفع|ضاعف|ضاعفت|أعلى|اعلى)/i;
const INTEGRITY_NEG_DIR_RE = /\b(?:decreased|reduced|cut|lowered|dropped|shrunk|halved|fell|eliminated|minimized|declined|slashed|shrank|lessened|lower)\b|(?:خفض|خفضت|قلل|قللت|انخفض|انخفضت|تراجع|تراجعت|قلّ|أقل|اقل)/i;

const INTEGRITY_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'for', 'with', 'by', 'on', 'in', 'at', 'from',
  'was', 'were', 'is', 'are', 'be', 'been', 'being', 'had', 'has', 'have', 'did', 'do', 'does',
  'not', 'never', 'no', 'without', 'failed', 'attempted', 'tried', 'my', 'our', 'their', 'his',
  'her', 'this', 'that', 'these', 'those', 'it', 'its', 'as', 'into', 'over', 'under', 'during',
  'across', 'through', 'helped', 'assisted', 'supported', 'contributed', 'participated',
  'led', 'owned', 'built', 'created', 'designed', 'developed', 'delivered', 'managed', 'drove',
  'achieved', 'spearheaded', 'executed', 'completed', 'improved', 'increased', 'decreased',
  'reduced', 'cut', 'lowered', 'grew', 'raised', 'boosted', 'dropped', 'expanded', 'doubled',
  'tripled', 'halved', 'rose', 'fell', 'accelerated', 'eliminated', 'minimized', 'declined',
  'في', 'من', 'على', 'إلى', 'الى', 'عن', 'مع', 'تم', 'لم', 'لا', 'لن', 'غير', 'بدون', 'دون',
  'ساعدت', 'ساهمت', 'شاركت', 'دعمت', 'زاد', 'زادت', 'خفض', 'خفضت', 'قلل', 'قللت', 'انخفض', 'ارتفع'
]);

function extractClauseTopicTokens(clause) {
  const norm = normalizeArabicForComparison(clause)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ');
  return new Set(
    norm.split(/\s+/)
      .filter(w => w.length >= 3 && !/^\d+$/.test(w) && !INTEGRITY_STOPWORDS.has(w))
  );
}

function getClauseDirection(clause) {
  const hasPos = INTEGRITY_POS_DIR_RE.test(clause);
  const hasNeg = INTEGRITY_NEG_DIR_RE.test(clause);
  if (hasPos && !hasNeg) return 'up';
  if (hasNeg && !hasPos) return 'down';
  return null;
}

function isClauseExplicitNegatedAction(clause) {
  return /\b(?:did\s+not|didn't|never|failed\s+to|could\s+not|couldn't|unable\s+to|was\s+not|wasn't|were\s+not|weren't|no\s+longer)\s+(?:[a-z]+\s+){0,2}(?:lead|led|own|owned|manage|managed|build|built|create|created|run|ran|direct|directed|deliver|delivered|reduce|reduced|increase|increased|cut|launch|launched|ship|shipped|design|designed|architect|architected|author|authored|write|wrote|complete|completed|deploy|deployed|migrate|migrated|achieve|achieved|drive|drove)\b|(?:^|[\s،,])(?:لم|لا|لن)\s+(?:أقد|اقُد|أقود|أدير|أملك|أبن|أصمم|أحقق|أخفض|أزيد|أنجح)/i.test(clause);
}

function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SENTENCE_ABBREVIATIONS = [
  'e.g', 'i.e', 'etc', 'vs', 'approx', 'Dr', 'Mr', 'Mrs', 'Ms', 'Prof', 'Sr', 'Jr',
  'St', 'No', 'Fig', 'Dept', 'Inc', 'Ltd', 'Co', 'Corp', 'U.S', 'U.K', 'U.S.A',
  'Ph.D', 'M.Sc', 'B.Sc', 'M.A', 'B.A', 'Jan', 'Feb', 'Mar', 'Apr', 'Jun', 'Jul',
  'Aug', 'Sep', 'Sept', 'Oct', 'Nov', 'Dec', 'al', 'ca', 'cf', 'viz'
];

/**
 * Splits text into sentences without breaking on decimals (1.5M, v2.0),
 * abbreviations (e.g., Dr., vs.), initials (J. R.), or ellipses.
 */
function splitSentences(text) {
  if (!text || typeof text !== 'string') return [];
  const DOT = '\u0001';
  let s = text;
  // Decimals and versions: digit.digit, v2.0.1, 1.5M
  s = s.replace(/(\d)\.(\d)/g, `$1${DOT}$2`);
  s = s.replace(/([A-Za-z])\.(\d)/g, `$1${DOT}$2`);
  // Ellipsis
  s = s.replace(/\.\.\./g, `${DOT}${DOT}${DOT}`);
  // Known abbreviations (protect every dot inside them)
  for (const abbr of SENTENCE_ABBREVIATIONS) {
    const pattern = abbr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\./g, '\\.');
    s = s.replace(new RegExp(`\\b${pattern}\\.`, 'gi'), (m) => m.replace(/\./g, DOT));
  }
  // Single-letter initials: "J. R. Smith"
  s = s.replace(/\b([A-Z])\.(?=\s)/g, `$1${DOT}`);
  // Domain-like tokens: example.org, Node.js
  s = s.replace(/([A-Za-z0-9])\.([A-Za-z])/g, `$1${DOT}$2`);
  const parts = s.split(/(?<=[.?!])\s+(?=["'(\[]?[A-Z0-9\u0600-\u06FF])/);
  return parts.map(p => p.split(DOT).join('.').trim()).filter(Boolean);
}

/**
 * Builds a flexible matcher for a phrase: hyphen/space variants, optional
 * trailing plural, and number-word/digit variants for experience phrases.
 */
function phraseToRegExp(phrase) {
  const words = String(phrase).toLowerCase().split(/[\s-]+/).filter(Boolean);
  if (words.length === 0) return null;
  const body = words.map(w => escapeRegExp(w)).join('[\\s-]+');
  try { return new RegExp(`\\b${body}s?\\b`, 'i'); } catch (_) { return null; }
}

const PHRASE_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'for', 'with', 'by', 'on', 'in', 'at',
  'from', 'that', 'this', 'was', 'were', 'are', 'is', 'into', 'across', 'through',
  'using', 'used', 'via', 'per', 'while', 'led', 'built', 'developed', 'designed',
  'improved', 'reduced', 'increased', 'delivered', 'worked', 'responsible', 'team',
  'teams', 'engineers', 'engineering', 'system', 'systems', 'platform', 'service',
  'services', 'new', 'core', 'senior', 'staff', 'principal'
]);

/**
 * Extracts distinctive phrases from a claim: tools, hyphenated compounds,
 * quantified experience ("8+ years", "Over 8 years"), and content n-grams.
 */
function extractClaimPhrases(claim) {
  const phrases = new Set();
  const text = String((claim && claim.text) || '');
  for (const tool of (claim && claim.tools) || []) {
    if (tool && tool.trim().length >= 3) phrases.add(tool.trim().toLowerCase());
  }
  // Hyphenated compounds e.g. two-phase commit
  for (const m of text.matchAll(/\b[A-Za-z]+(?:-[A-Za-z]+)+(?:\s+[A-Za-z]+)?/g)) {
    phrases.add(m[0].toLowerCase());
  }
  // Quantified experience: digits/words, optional +, optional "Over"
  for (const m of text.matchAll(/\b(?:over\s+|more than\s+)?(\d+|[a-z]+)\s*\+?\s*years?\b/gi)) {
    phrases.add(m[0].toLowerCase().replace(/\s+/g, ' '));
    phrases.add(`${m[1].toLowerCase()} years`);
  }
  // Content bigrams/trigrams
  const tokens = text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !PHRASE_STOPWORDS.has(w));
  for (let n = 2; n <= 3; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      phrases.add(tokens.slice(i, i + n).join(' '));
    }
  }
  return [...phrases];
}

const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90
};

function parseNumberWordPhrase(phrase) {
  const clean = phrase.toLowerCase().replace(/[-\s]+/g, ' ').trim();
  const tokens = clean.split(' ').filter(Boolean);
  if (tokens.length === 0) return null;

  let total = 0;
  let current = 0;
  let hasNumber = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === 'and') continue;

    if (token === 'point' && i + 1 < tokens.length) {
      const next = tokens[++i];
      const dec = NUMBER_WORDS[next] !== undefined ? NUMBER_WORDS[next] : parseFloat(next);
      if (!isNaN(dec)) {
        current += dec / 10;
        hasNumber = true;
      }
      continue;
    }

    if (NUMBER_WORDS[token] !== undefined) {
      current += NUMBER_WORDS[token];
      hasNumber = true;
    } else if (token === 'hundred') {
      current = (current === 0 ? 1 : current) * 100;
      hasNumber = true;
    } else if (token === 'thousand') {
      total += (current === 0 ? 1 : current) * 1000;
      current = 0;
      hasNumber = true;
    } else if (token === 'million') {
      total += (current === 0 ? 1 : current) * 1000000;
      current = 0;
      hasNumber = true;
    } else if (token === 'billion') {
      total += (current === 0 ? 1 : current) * 1000000000;
      current = 0;
      hasNumber = true;
    } else if (!isNaN(parseFloat(token))) {
      current += parseFloat(token);
      hasNumber = true;
    } else {
      return null;
    }
  }
  return hasNumber ? (total + current) : null;
}

function normalizeNumberWords(text) {
  if (!text || typeof text !== 'string') return text;
  // Protect spelled-number hyphenated compounds (two-phase, one-way,
  // zero-trust, three-tier): the number word is part of a technical term,
  // not a quantity. True number phrases (twenty-one) stay unprotected.
  let s = text.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)-([a-z]+)\b/gi, (m, num, rest) =>
    (NUMBER_WORDS[rest.toLowerCase()] !== undefined || /^(hundred|thousand|million|billion)$/i.test(rest))
      ? m
      : `___NUMWORD_${num.toLowerCase()}_${rest.toLowerCase()}___`);

  const NUM_WORD_PATTERN = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\s]+(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|and|point|[0-9]+))*\b/gi;

  s = s.replace(NUM_WORD_PATTERN, (match) => {
    const val = parseNumberWordPhrase(match);
    return val !== null ? String(val) : match;
  });

  s = s.replace(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:percent|percentage)\b/gi, '$1%');
  s = s.replace(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:dollars?|usd)\b/gi, '$$$1');
  s = s.replace(/___NUMWORD_([a-z]+)_([a-z]+)___/g, '$1-$2');
  return s;
}

function getBaseUnit(unit) {
  if (!unit) return '';
  let u = unit.toLowerCase().trim();
  const parts = u.split(/\s+/);
  if (parts.length > 1) {
    u = parts[parts.length - 1];
  }
  if (u.endsWith('ies')) u = u.slice(0, -3) + 'y';
  else if (/(?:ss|[xz]|[sc]h)es$/i.test(u)) u = u.slice(0, -2);
  else if (u.endsWith('s') && !u.endsWith('ss') && u !== 'redis' && u !== 'postgres' && u !== 'aws') u = u.slice(0, -1);
  return u;
}

function getTitleSeniority(title) {
  if (!title || typeof title !== 'string') return 0;
  const t = title.toLowerCase();
  if (/\b(?:chief\s+[a-z]+|cto|ceo|cio|ciso|cpo|coo)\b/i.test(t)) return 6;
  if (/\b(?:vice\s+president|vp|svp|evp)\b/i.test(t)) return 5;
  if (/\b(?:head\s+of|director|managing\s+director)\b/i.test(t)) return 4;
  if (/\b(?:principal|fellow|distinguished)\b/i.test(t)) return 3;
  if (/\b(?:staff|lead)\b/i.test(t)) return 2;
  if (/\b(?:senior|sr\.)\b/i.test(t)) return 1;
  return 0;
}

function normalizeCompValue(str) {
  if (!str) return '';
  const s = str.trim().toLowerCase();
  const latMatch = s.match(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|seconds)$/);
  if (latMatch) {
    let ms = parseFloat(latMatch[1]);
    if (latMatch[2] === 's' || latMatch[2] === 'seconds') ms = Math.round(ms * 1000);
    return `${ms}ms`;
  }
  const pctMatch = s.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (pctMatch) return `${parseFloat(pctMatch[1])}%`;
  const durMatch = s.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);
  if (durMatch) {
    const unit = getBaseUnit(durMatch[2]);
    return `${parseFloat(durMatch[1])} ${unit}`;
  }
  return s;
}

function extractComparatives(text) {
  if (!text || typeof text !== 'string') return [];
  const results = [];
  const compRegex = /\bfrom\s+(\d+(?:\.\d+)?\s*(?:%|ms|milliseconds|s|seconds|days?|weeks?|months?|hours?|templates?|pods?|services?)?)\s+(?:down\s+to|to)\s+(?:just\s+|under\s+|approximately\s+|nearly\s+|around\s+)?(\d+(?:\.\d+)?\s*(?:%|ms|milliseconds|s|seconds|days?|weeks?|months?|hours?|templates?|pods?|services?)?)(?!\w)/gi;
  let match;
  while ((match = compRegex.exec(text)) !== null) {
    let before = match[1].trim();
    let after = match[2].trim();
    const unitMatchB = before.match(/^[0-9.]+\s*([a-z%]+)$/i);
    const unitMatchA = after.match(/^[0-9.]+\s*([a-z%]+)$/i);
    if (!unitMatchB && unitMatchA) {
      before = `${before} ${unitMatchA[1]}`;
    } else if (unitMatchB && !unitMatchA) {
      after = `${after} ${unitMatchB[1]}`;
    }
    results.push({
      raw: match[0],
      before,
      after,
      index: match.index
    });
  }
  const compInverseRegex = /\b(?:down\s+to|to)\s+(?:just\s+|under\s+|approximately\s+|nearly\s+|around\s+)?(\d+(?:\.\d+)?\s*(?:%|ms|milliseconds|s|seconds|days?|weeks?|months?|hours?|templates?|pods?|services?)?)\s+from\s+(?:an?\s+(?:initial|baseline|previous)\s+)?(\d+(?:\.\d+)?\s*(?:%|ms|milliseconds|s|seconds|days?|weeks?|months?|hours?|templates?|pods?|services?)?)(?!\w)/gi;
  while ((match = compInverseRegex.exec(text)) !== null) {
    let after = match[1].trim();
    let before = match[2].trim();
    const unitMatchB = before.match(/^[0-9.]+\s*([a-z%]+)$/i);
    const unitMatchA = after.match(/^[0-9.]+\s*([a-z%]+)$/i);
    if (!unitMatchB && unitMatchA) {
      before = `${before} ${unitMatchA[1]}`;
    } else if (unitMatchB && !unitMatchA) {
      after = `${after} ${unitMatchB[1]}`;
    }
    results.push({
      raw: match[0],
      before,
      after,
      index: match.index
    });
  }
  return results;
}

const TECH_VERSION_PATTERNS = [
  /\bOAuth\s*2(?:\.0)?\b/gi,
  /\bHTTP\s*\/\s*[123](?:\.[01])?\b/gi,
  /\bLayer\s*[47]\b/gi,
  /\bL[47]\b/gi,
  /\bTLS\s*1\.[23]\b/gi,
  /\bSSL\s*[23](?:\.0)?\b/gi,
  /\bISO\s*27001\b/gi,
  /\bSOC\s*2\b/gi,
  /\bFIPS\s*140-2\b/gi,
  /\bPCI-DSS\s*3\.2\b/gi,
  /\bIPv[46]\b/gi,
  /\bS3\b/gi,
  /\bEC2\b/gi,
  /\bARM64\b/gi,
  /\bx86[-_]64\b/gi,
  /\bx86\b/gi,
  /\bamd64\b/gi,
  /\bSHA-?(?:256|512|1)\b/gi,
  /\bAES-?(?:128|192|256)\b/gi,
  /\bRSA-?(?:1024|2048|4096)\b/gi,
  /\bPython\s*3(?:\.\d+)?\b/gi,
  /\bNode(?:\.js)?\s*(?:16|18|20|22)\b/gi,
  /\bWeb3\b/gi,
  /\b3D\b/gi,
  /\bp(?:99|95|90|50)\b/gi,
  /\b30\s+under\s+30\b/gi,
  /\b40\s+under\s+40\b/gi,
  /\bzero-(?:trust|downtime|copy)\b/gi,
  // The national programme name, not a quantity (exact phrase only).
  /\bVision\s+2030\b/gi,
  /رؤية\s+2030\b/g
];

/**
 * A claim counts as confirmed only when its status is VERIFIED. A claim with
 * no status at all is the legacy shape CareerDossier also reads as VERIFIED.
 * Anything else (CONFIRM, or any unknown value) is unconfirmed.
 */
function isConfirmedClaim(claim) {
  return Boolean(claim)
    && claim.pendingConfirmation !== true
    && (claim.status === undefined || claim.status === 'VERIFIED')
    && !claimHasConfirmMarker(claim);
}

function metricsText(claim, separator = ' ') {
  return (Array.isArray(claim.metrics) ? claim.metrics : []).map(metricToText).join(separator);
}

function isConfirmedRecord(record) {
  if (hasConfirmMarker(record)) return false;
  if (typeof record === 'string') return true;
  if (!record || typeof record !== 'object') return false;
  if (record.pendingConfirmation === true) return false;
  if (record.status === undefined) return true;
  return String(record.status === null ? '' : record.status).trim().toUpperCase() === 'VERIFIED';
}

function isConfirmedCandidateField(candidate, value, ...statusKeys) {
  if (!candidate || !value) return false;
  if (candidate.pendingConfirmation === true) return false;
  for (const statusKey of statusKeys) {
    if (statusKey && candidate[statusKey] !== undefined && String(candidate[statusKey] === null ? '' : candidate[statusKey]).trim().toUpperCase() !== 'VERIFIED') return false;
  }
  return !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(value));
}

/**
 * Masks the candidate's own email and phone number (exactly as recorded in the
 * dossier, ignoring phone separators) so a CV header is not read as metrics.
 */
function maskCandidateContact(text, candidate) {
  if (!candidate) return text;
  let s = text;
  const email = String(candidate.email || '').trim();
  if (email.includes('@')) {
    s = s.replace(new RegExp(`(?<![\\w.+-])${escapeRegExp(email)}(?![\\w-])`, 'gi'), ' [email] ');
  }
  const digits = String(candidate.phone || '').replace(/\D/g, '');
  if (digits.length >= 7) {
    const body = digits.split('').join('[\\s().-]*');
    s = s.replace(new RegExp(`(?<![\\d+])\\+?\\(?${body}(?!\\d)`, 'g'), ' [phone] ');
  }
  return s;
}

// GCC countries and major cities, plus the places already accepted before.
const KNOWN_PLACES = /^(?:saudi arabia|ksa|riyadh|jeddah|dammam|khobar|al khobar|dhahran|jubail|makkah|mecca|madinah|medina|tabuk|uae|united arab emirates|dubai|abu dhabi|sharjah|qatar|doha|bahrain|manama|kuwait|kuwait city|oman|muscat|london|cambridge|uk|usa|remote)$/i;

const NOT_PAST_TENSE = /^(?:interested|excited|thrilled|delighted|motivated|pleased|based|located|stationed|advertised|posted|listed|described|need|speed|indeed|proceed|succeed|exceed)$/i;

/**
 * True when the words leading up to "at <Org>" speak of applying to, joining
 * or being located at the organisation — and say nothing in the past tense.
 * Used for the target vacancy's company and for NEOM (a place that is also an
 * employer): both are known entities there, never as a claimed employer.
 */
function isApplicationOrLocationContext(textBefore) {
  const clause = textBefore.split(/[,;:]/).pop();
  const hasCue = /\b(?:apply(?:ing)?|application|candidacy|interest(?:ed)?\s+in|opportunity|vacancy|(?:to|would|will)\s+join)\b/i.test(clause) ||
    /(?<![-\w])(?:based|located|relocat(?:e|ing)|on[- ]?site)\s*$/i.test(clause);
  if (!hasCue) return false;
  if (/\b(?:was|were|been|had|built|ran|grew|drove|held|began|took|made|won|led|oversaw|years?|while|since|during|tenure|former(?:ly)?|previous(?:ly)?)\b/i.test(clause)) return false;
  return !(clause.match(/\b[a-z]+ed\b/gi) || []).some(w => !NOT_PAST_TENSE.test(w));
}

const DATE_PATTERNS = [
  /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi,
  /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}\b/gi,
  /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g,
  /\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g
];

/** "03/2016" and "03-2016" are dates: keep the year, which is what gets checked, and drop the month number. */
function dropDateMonths(text) {
  return text.replace(/(?<![\d/.-])(?:0?[1-9]|1[0-2])[/-]((?:19|20)\d{2})(?![\d/]|-\d)/g, '$1');
}

function extractNumericTokens(text) {
  if (!text || typeof text !== 'string') return [];
  let s = normalizeNumberWords(text);
  // Strip bracketed claim-ID tags ([C-01], [CLM-001], [CONFIRM]) so tag digits
  // are never mistaken for fabricated numeric metrics.
  s = s.replace(/\[(?:\s*CONFIRM\b[^\]\n]{0,80}|[A-Za-z][A-Za-z0-9_-]*-\d[A-Za-z0-9_-]*)\]/gi, ' ___CLAIM_TAG___ ');
  for (const pat of TECH_VERSION_PATTERNS) {
    s = s.replace(pat, ' ___TECH___ ');
  }
  for (const pat of DATE_PATTERNS) {
    s = s.replace(pat, ' ___DATE___ ');
  }
  s = dropDateMonths(s);
  s = s.replace(/\b\d+(?:st|nd|rd|th)\b/gi, ' ___ORDINAL___ ');
  // Mask decimal and standard duration/latency units before token extraction
  s = s.replace(/(?:\b\d+(?:\.\d+)?|\.\d+)\s*(?:ms|milliseconds)\b/gi, ' ___LATENCY___ ');
  s = s.replace(/(?:\b\d+\.\d+|\.\d+)\s*(?:s|seconds)\b/gi, ' ___LATENCY___ ');
  s = s.replace(/\b\d+\s*seconds\b/gi, ' ___LATENCY___ ');
  s = s.replace(/\b\d{1,3}\s*s\b/gi, ' ___LATENCY___ ');

  const numbers = [];
  const numRegex = /\b(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(k|m|b|bn|x)?\b/gi;
  let m;
  while ((m = numRegex.exec(s)) !== null) {
    let val = parseFloat(m[1].replace(/,/g, ''));
    const suffix = (m[2] || '').toLowerCase();
    if (suffix === 'k') val *= 1e3;
    else if (suffix === 'm') val *= 1e6;
    else if (suffix === 'b' || suffix === 'bn') val *= 1e9;
    if (!isNaN(val)) {
      numbers.push({
        raw: m[0],
        val,
        suffix,
        index: m.index
      });
    }
  }
  return numbers;
}

/**
 * Extracts numbers, metrics, tools, and entity mentions from text.
 * @param {string} text Input draft text
 * @returns {Object} Extracted entities with normalized values and units
 */
function extractEntities(text) {
  if (!text || typeof text !== 'string') {
    return {
      metrics: [],
      latencies: [],
      percentages: [],
      currencies: [],
      throughputs: [],
      counts: [],
      headcounts: []
    };
  }

  const normText = normalizeNumberWords(text);

  // 1. Latencies (e.g. 180ms, 42ms, 10ms, 41ms, 5ms, 20ms, 0.042s, 0.010s, 3.8s, 1.1s, 10 milliseconds)
  const latencies = [];
  const latencyRegex = /(?<![\d.])(\d+(?:\.\d+)?)[ \t]*(ms|milliseconds|s|seconds)\b/gi;
  let match;
  while ((match = latencyRegex.exec(normText)) !== null) {
    const rawVal = parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    let msVal = rawVal;
    if (unit === 's' || unit === 'seconds') {
      msVal = Math.round(rawVal * 1000);
    }
    latencies.push({
      raw: match[0].trim(),
      rawVal,
      unit,
      msVal,
      index: match.index
    });
  }

  // 2. Percentages (e.g. 75%, 80%, 34%, 99.99%, 62%, 54%, 88%, 19%, 25%, 50%)
  const percentages = [];
  const percentRegex = /(?<![\d.])(\d+(?:\.\d+)?)[ \t]*%(?!\w)/g;
  while ((match = percentRegex.exec(normText)) !== null) {
    percentages.push({
      raw: match[0].trim(),
      value: parseFloat(match[1]),
      index: match.index
    });
  }

  // 3. Monetary / Currencies (e.g. $2,500,000, $2.5M, $480,000, $12,000,000, $50 million, GBP 140 million, 3 million dollars)
  const currencies = [];
  const currRegex = /(?:(\$|USD|GBP|EUR|SAR|AED)[ \t]*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)[ \t]*(k|m|b|thousand|million|billion)?|(?<![\d.,])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)[ \t]*(k|m|b|thousand|million|billion)?[ \t]*(dollars?|usd|gbp|eur|sar|aed))\b/gi;
  while ((match = currRegex.exec(normText)) !== null) {
    let sym, numPart, multStr;
    if (match[1]) {
      sym = match[1].toUpperCase() === '$' ? 'USD' : match[1].toUpperCase();
      numPart = parseFloat(match[2].replace(/,/g, ''));
      multStr = (match[3] || '').toLowerCase();
    } else {
      sym = match[6].toUpperCase();
      if (sym.startsWith('DOLLAR')) sym = 'USD';
      numPart = parseFloat(match[4].replace(/,/g, ''));
      multStr = (match[5] || '').toLowerCase();
    }
    let mult = 1;
    if (multStr === 'k' || multStr === 'thousand') mult = 1e3;
    else if (multStr === 'm' || multStr === 'million') mult = 1e6;
    else if (multStr === 'b' || multStr === 'billion') mult = 1e9;
    currencies.push({
      raw: match[0].trim(),
      currency: sym,
      rawNum: numPart,
      amount: numPart * mult,
      index: match.index
    });
  }

  // 4. Throughputs / Rates (e.g. 500,000 RPS, 14,000 requests per second, 50,000 metrics/sec)
  const throughputs = [];
  const tpRegex = /(?<![\d.,])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+)[ \t]*(?:peak[ \t]*)?(?:requests[ \t]*per[ \t]*second|rps|metrics[ \t]*(?:\/|per[ \t]*)sec(?:ond)?|events[ \t]*(?:\/|per[ \t]*)sec(?:ond)?)\b/gi;
  while ((match = tpRegex.exec(normText)) !== null) {
    throughputs.push({
      raw: match[0].trim(),
      rate: parseFloat(match[1].replace(/,/g, '')),
      index: match.index
    });
  }

  // 5. Counts with scale/unit (e.g. 600 pods, 120+ microservices, 8 engineers, 45 clusters, 25 projects, 50 accounts)
  const counts = [];
  const headcounts = [];
  const NON_COUNT_NOUNS = new Set([
    'ms', 'rps', 'is', 'was', 'has', 'this', 'less', 'plus', 'across', 'status',
    'consensus', 'analysis', 'basis', 'canvas', 'focus', 'express', 'postgres',
    'redis', 'kubernetes', 'istio', 'aws', 'percent', 'percentage', 'dollars',
    'dollar', 'usd', 'gbp', 'eur', 'sar', 'aed', 'seconds', 'milliseconds', 'p99', 'p95', 'p50',
    'sla', 'scale', 'k8s', 'mau', 'annually', 'daily', 'monthly', 'weekly', 'hourly', 'saving', 'savings', 'mtls', 'spiffe', 'time', 'times'
  ]);

  let textForCounts = normText;
  const currMaskRegex = /(?:(\$|£|€|USD|GBP|EUR|SAR|AED)[ \t]*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)[ \t]*(k|m|b|thousand|million|billion)?|(?<![\d.,])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)[ \t]*(k|m|b|thousand|million|billion)?[ \t]*(dollars?|pounds?|euros?|usd|gbp|eur|sar|aed))\b/gi;
  textForCounts = textForCounts.replace(currMaskRegex, ' ___CURRENCY___ ');

  for (const pat of TECH_VERSION_PATTERNS) {
    textForCounts = textForCounts.replace(pat, ' ___TECH___ ');
  }
  for (const pat of DATE_PATTERNS) {
    textForCounts = textForCounts.replace(pat, ' ___DATE___ ');
  }
  // "2019 - Present" is a date range, not 2019 of something; the year itself is still checked with the numeric tokens.
  textForCounts = dropDateMonths(textForCounts).replace(/\b(?:19|20)\d{2}\s*(?:[-–—]|to|until|till)\s*(?:present|current|now|ongoing|(?:(?:to|till)\s+)?date|today)\b/gi, ' ___DATE___ ');
  textForCounts = textForCounts.replace(/\b\d+(?:st|nd|rd|th)\b/gi, ' ___ORDINAL___ ');

  const phraseRegex = /(?<![\$£€,0-9]|\b(?:USD|GBP|EUR|SAR|AED)\s*)\b(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*(million\s+|billion\s+)?(?:\+|\s|-|\b)\s*([a-zA-Z0-9_/-]+(?:\s+[a-zA-Z0-9_/-]+)*?)(?=\s+(?:while|using|through|delivering|leading|reducing|increasing|sustaining|preserving|improving|cutting|saving|handling|processing|hosting|managing|maintaining|operating|serving|resulting|generating|enabling|via)\b|\s+(?:at|while\s+at|for|with|in|across|over|from|into|onto)\s+(?:[A-Z]|\d)|\s+(?:and|or)\s+(?:managed|maintained|led|operated|built|delivered|deployed|engineered|reduced|oversaw)\b|[,.;!?]|\s*$)\b/gi;
  while ((match = phraseRegex.exec(textForCounts)) !== null) {
    const rawValStr = match[1].replace(/,/g, '');
    const baseVal = parseFloat(rawValStr);
    const multStr = (match[2] || '').trim().toLowerCase();
    let mult = 1;
    if (multStr === 'million') mult = 1e6;
    if (multStr === 'billion') mult = 1e9;

    let words = match[3].trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;

    // A second quantity embedded in the phrase ("10 clusters and 25
    // microservices") starts its own count: truncate this phrase at that
    // number and rewind so the next iteration extracts it separately.
    const embeddedNumIdx = words.findIndex((w, i) => i > 0 && /^\d/.test(w));
    if (embeddedNumIdx > 0) {
      const numOffset = match[3].search(/\s\d/);
      if (numOffset >= 0) {
        phraseRegex.lastIndex = match.index + match[0].indexOf(match[3]) + numOffset + 1;
      }
      words = words.slice(0, embeddedNumIdx);
      while (words.length && /^(and|or|,)$/i.test(words[words.length - 1])) words.pop();
      if (words.length === 0) continue;
    }

    let chosenNounIndex = -1;
    // A duration directly after the number ("8 years of ...") is the unit;
    // trailing nouns describe the field, not what was counted.
    if (/^(year|years|month|months|week|weeks|day|days|hour|hours)$/i.test(words[0])) {
      chosenNounIndex = 0;
    }
    for (let i = words.length - 1; chosenNounIndex === -1 && i >= 0; i--) {
      const candidateNoun = words[i].toLowerCase();
      if (NON_COUNT_NOUNS.has(candidateNoun)) continue;
      if (candidateNoun.endsWith('s') ||
          /^(people|person|staff|report|reports|member|members|developer|developers|engineer|engineers|architect|architects)$/.test(candidateNoun) ||
          /^(day|week|month|year|project|site|cluster|account|deliverable|hour|pod|service|microservice|node|template|pipeline|database|table|squad|application|app|facility|storefront|client|brand|instance|repo|repository)$/.test(candidateNoun)) {
        chosenNounIndex = i;
        break;
      }
    }

    if (chosenNounIndex === -1 && words.length > 0) {
      const last = words[words.length - 1].toLowerCase();
      if (!NON_COUNT_NOUNS.has(last) && !/^\d+$/.test(last)) {
        chosenNounIndex = words.length - 1;
      }
    }

    if (chosenNounIndex === -1) continue;

    const rawNoun = words[chosenNounIndex].toLowerCase();
    const modifier = words.slice(0, chosenNounIndex).join(' ');
    const unit = (modifier ? `${modifier} ${rawNoun}` : rawNoun).toLowerCase();
    const baseUnit = getBaseUnit(rawNoun);
    const total = baseVal * mult;
    const isHeadcount = /^(people|member|engineer|software engineer|developer|report|direct report|staff)$/.test(baseUnit);
    const rawPhrase = `${match[1]}${multStr ? ' ' + multStr : ''} ${unit}`;

    counts.push({
      raw: rawPhrase,
      modifier,
      rawNoun,
      unit,
      baseUnit,
      total,
      isHeadcount,
      index: match.index
    });

    if (isHeadcount) {
      headcounts.push({
        raw: rawPhrase,
        count: total,
        unit,
        baseUnit,
        index: match.index
      });
    }
  }

  // Explicit team/division/squad leadership phrases (e.g. "team of N people", "division of N engineers", "led a team of N")
  const teamPhraseRegex = /\b(?:team|division|group|squad|organization|org)\s+(?:of\s+)?(\d+)\b/gi;
  while ((match = teamPhraseRegex.exec(normText)) !== null) {
    const count = parseInt(match[1], 10);
    if (!headcounts.some(h => h.count === count)) {
      headcounts.push({
        raw: match[0].trim(),
        count,
        unit: 'people',
        baseUnit: 'people',
        index: match.index
      });
      counts.push({
        raw: match[0].trim(),
        unit: 'people',
        baseUnit: 'people',
        total: count,
        isHeadcount: true,
        index: match.index
      });
    }
  }

  // General legacy metrics list for backwards-compatibility
  const metrics = [];
  const numRegex = /(?:(\$|GBP|SAR|AED)[ \t]*)?(?<![\d.,])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+)[ \t]*(%|ms|s|k|M|B|rps|billion|million|pods|services|templates|squads|engineers|months)?/gi;
  while ((match = numRegex.exec(normText)) !== null) {
    metrics.push({
      raw: match[0].trim(),
      currency: match[1] || null,
      value: match[2].replace(/,/g, ''),
      unit: match[3] || null,
      index: match.index
    });
  }

  return {
    metrics,
    latencies,
    percentages,
    currencies,
    throughputs,
    counts,
    headcounts
  };
}

const TECH_CATALOG = [
  // --- Workflow Orchestrators ---
  { name: 'apache airflow', regex: /\b(?:apache\s+)?airflow\b/i },
  // Require brand/workflow context for "Temporal" so lowercase "with temporal analysis" never false-positives
  { name: 'temporal', regex: /\btemporal\.io\b|\b(?:using|with|in|via|built\s+on|orchestrated\s+with)\s+Temporal\b|\btemporal\s+(?:workflows?|workers?|activities?|sdk|cluster|server)\b/ },
  { name: 'prefect', regex: /\bprefect\b/i },
  { name: 'dagster', regex: /\bdagster\b/i },
  { name: 'luigi', regex: /\bluigi\b/i },
  { name: 'argo', regex: /\bargo(?:\s+workflows|\s+cd)?\b/i },
  { name: 'kubeflow', regex: /\bkubeflow\b/i },
  { name: 'camunda', regex: /\bcamunda\b/i },
  { name: 'celery', regex: /\bcelery\b/i },
  { name: 'aws step functions', regex: /\b(?:aws\s+)?step\s+functions\b/i },
  { name: 'airbyte', regex: /\bairbyte\b/i },
  { name: 'n8n', regex: /\bn8n\b/i },

  // --- Programming Languages ---
  { name: 'c', customMatch: mentionsStandaloneC, regex: /(?!)/ },
  { name: 'ruby', regex: /\bruby(?:\s+on\s+rails)?\b/i },
  { name: 'c#', regex: /\b(?:c#|csharp)(?!\w)|(?<![\w])\.net(?:\s+core)?\b/i },
  { name: 'c++', regex: /\b(?:c\+\+|cpp)(?!\w)/i },
  { name: 'java', regex: /\bjava\b(?!script)/i },
  { name: 'php', regex: /\bphp\b/i },
  { name: 'dart', regex: /\bdart\b/i },
  { name: 'julia', regex: /\bjulia\b/i },
  { name: 'clojure', regex: /\bclojure\b/i },
  { name: 'rust', regex: /\brust\b/i },
  { name: 'go', customMatch: mentionsGoLang, regex: /(?<![A-Za-z0-9-])(?:golang|Go)(?![A-Za-z0-9-])/ },
  { name: 'scala', regex: /\bscala\b/i },
  { name: 'elixir', regex: /\belixir\b/i },
  { name: 'kotlin', regex: /\bkotlin\b/i },
  { name: 'swift', regex: /\bswift\b/i },
  { name: 'python', regex: /\bpython(?:3)?\b/i },
  { name: 'typescript', regex: /\btypescript\b/i },
  { name: 'javascript', regex: /\bjavascript\b/i },
  { name: 'r', regex: /\b(?:r\s+language|r\s+programming|\br\s+package|(?:using|in|with)\s+R)\b/ },
  { name: 'perl', regex: /\bperl\b/i },
  { name: 'haskell', regex: /\bhaskell\b/i },
  { name: 'lua', regex: /\blua\b/i },
  { name: 'ocaml', regex: /\bocaml\b/i },
  { name: 'zig', regex: /\bzig\b/i },
  { name: 'solidity', regex: /\bsolidity\b/i },

  // --- Infrastructure as Code & Cloud Platforms ---
  { name: 'terraform', regex: /\bterraform\b/i },
  { name: 'terraformcloud', regex: /\bterraformcloud\b/i },
  { name: 'ansible', regex: /\bansible\b/i },
  { name: 'pulumi', regex: /\bpulumi\b/i },
  { name: 'cloudformation', regex: /\bcloudformation\b/i },
  { name: 'aws lambda', regex: /\b(?:aws\s+)?lambda\b/i },

  // --- Distributed Data & Streaming ---
  { name: 'apache spark', regex: /\b(?:apache\s+)?spark\b/i },
  { name: 'apache flink', regex: /\b(?:apache\s+)?flink\b/i },
  { name: 'apache beam', regex: /\b(?:apache\s+)?beam\b/i },
  { name: 'apache kafka', regex: /\b(?:apache\s+)?kafka\b/i },
  { name: 'rabbitmq', regex: /\brabbitmq\b/i },
  { name: 'apache pulsar', regex: /\b(?:apache\s+)?pulsar\b/i },
  { name: 'snowflake', regex: /\bsnowflake\b/i },
  { name: 'databricks', regex: /\bdatabricks\b/i },
  { name: 'dbt', regex: /\bdbt\b/i },
  { name: 'hadoop', regex: /\bhadoop\b/i },
  { name: 'hive', regex: /\bhive\b/i },

  // --- Databases & Storage ---
  { name: 'dynamodb', regex: /\bdynamodb\b/i },
  { name: 'cassandra', regex: /\bcassandra\b/i },
  { name: 'couchbase', regex: /\bcouchbase\b/i },
  { name: 'mongodb', regex: /\bmongodb\b/i },
  { name: 'neo4j', regex: /\bneo4j\b/i },
  { name: 'bigquery', regex: /\bbigquery\b/i },
  { name: 'redshift', regex: /\bredshift\b/i },
  { name: 'cockroachdb', regex: /\bcockroachdb\b|\bcockroach\s+db\b/i },
  { name: 'scylladb', regex: /\bscylladb\b/i },
  { name: 'clickhouse', regex: /\bclickhouse\b/i },

  // --- Frameworks & Libraries ---
  { name: 'pytorch', regex: /\bpytorch\b/i },
  { name: 'tensorflow', regex: /\btensorflow\b/i },
  { name: 'keras', regex: /\bkeras\b/i },
  { name: 'fastapi', regex: /\bfastapi\b/i },
  { name: 'django', regex: /\bdjango\b/i },
  { name: 'flask', regex: /\bflask\b/i },
  { name: 'spring boot', regex: /\bspring\s+boot\b/i },
  { name: 'vue', regex: /\bvue(?:\.js|js)?\b/i },
  { name: 'angular', regex: /\bangular(?:\.js|js)?\b/i },
  { name: 'phoenix', regex: /\bphoenix(?:\s+framework)?\b/i },
  { name: 'graphql', regex: /\bgraphql\b/i },
  { name: 'salesforce', regex: /\bsalesforce(?:\s+crm)?\b/i },
  { name: 'jenkins', regex: /\bjenkins\b/i },
  { name: 'circleci', regex: /\bcircleci\b/i },

  // --- Cloud, Containers, Data & Enterprise Tools ---
  { name: 'kubernetes', regex: /\b(?:kubernetes|k8s)\b/i },
  { name: 'docker', regex: /\bdocker\b/i },
  { name: 'aws', regex: /\b(?:aws|amazon\s+web\s+services)\b/i },
  { name: 'azure', regex: /\b(?:microsoft\s+)?azure\b/i },
  { name: 'gcp', regex: /\b(?:gcp|google\s+cloud(?:\s+platform)?)\b/i },
  { name: 'react', regex: /\breact\.?js\b|\b(?:using|with|in)\s+(?:[A-Za-z0-9.#+-]+(?:\s*,\s*|\s+and\s+|\s*\/\s*)){0,4}react\b|\breact\s+(?:apps?|components?|hooks?|frontend|ui|native|developer|engineer|ecosystem)\b/i },
  { name: 'node.js', regex: /\bnode\.?js\b|\b(?:using|with|in)\s+(?:[A-Za-z0-9.#+-]+(?:\s*,\s*|\s+and\s+|\s*\/\s*)){0,4}node\b/i },
  { name: 'next.js', regex: /\bnext\.?js\b/i },
  { name: 'redux', regex: /\bredux\b/i },
  { name: 'svelte', regex: /\bsvelte\b/i },
  { name: 'redis', regex: /\bredis\b/i },
  { name: 'mysql', regex: /\bmysql\b/i },
  { name: 'oracle', regex: /\boracle\s+(?:db|database|cloud|sql|erp|pl\/sql)\b|\b(?:using|with|in|managed)\s+(?:[A-Za-z0-9.#+-]+(?:\s*,\s*|\s+and\s+|\s*\/\s*)){0,4}oracle\b/i },
  { name: 'elasticsearch', regex: /\belasticsearch\b/i },
  { name: 'istio', regex: /\bistio\b/i },
  { name: 'grafana', regex: /\bgrafana\b/i },
  { name: 'postgresql', regex: /\b(?:postgresql|postgres)\b/i },
  { name: 'sap', regex: /\bsap\b/i },
  { name: 'tableau', regex: /\btableau\b/i },
  { name: 'power bi', regex: /\bpower\s*bi\b/i },
  { name: 'zendesk', regex: /\bzendesk\b/i },
  { name: 'excel', regex: /\b(?:microsoft|ms)\s+excel\b|\b(?:using|with|in)\s+(?:[A-Za-z0-9.#+-]+(?:\s*,\s*|\s+and\s+|\s*\/\s*)){0,4}excel\b|\bexcel\s+(?:dashboards?|spreadsheets?|models?|pivots?|macros?|formulas?|sheets?|workbooks?)\b/i }
];

const CREDENTIAL_CATALOG = [
  { name: 'AWS Certified Solutions Architect Professional', regex: /\bAWS\s+Certified\s+Solutions\s+Architect\s+Professional\b/i },
  { name: 'AWS Certified', regex: /\bAWS\s+Certified\b/i },
  { name: 'Google Cloud Fellow', regex: /\bGoogle\s+Cloud\s+Fellow\b/i },
  { name: 'Google Cloud Certified', regex: /\bGoogle\s+Cloud\s+Certified\b/i },
  { name: 'Azure Certified', regex: /\bAzure\s+(?:Certified|Solutions\s+Architect)\b/i },
  { name: 'CISSP', regex: /\bCISSP\b/i },
  { name: 'CompTIA Security+', regex: /\bCompTIA\s+Security\+?\b/i },
  { name: 'CompTIA', regex: /\bCompTIA\b/i },
  { name: 'PMP', regex: /\bPMP\b/i }
];

class ClaimVerifier {
  /**
   * Evaluates a single draft sentence or test case against candidate dossier.
   * @param {Object|string} draftCase Case object or plain sentence string
   * @param {Object} dossier Candidate dossier object
   * @param {Object} [options]
   * @param {string} [options.targetCompany] Company of the vacancy the draft is written for
   * @returns {{ passed: boolean, violations: Array<{ code: string, details: string, [key: string]: any }> }}
   */
  static verifySentence(draftCase, dossier, options = {}) {
    const isObject = typeof draftCase === 'object' && draftCase !== null;
    const rawText = isObject ? (draftCase.draftText || draftCase.text || draftCase.content || '') : String(draftCase);
    // The candidate's own contact details are not metrics.
    const maskedRaw = maskCandidateContact(rawText, dossier.candidate);
    // Comparison-only Arabic normalization (never mutates original text in outputs)
    const text = normalizeArabicForComparison(maskedRaw);
    const claimIds = isObject ? (draftCase.claimIds || []) : [];
    const targetCompany = String(options.targetCompany || '').toLowerCase().trim();

    const violations = [];

    // Collect allowed baseline metrics, tools, employers, credentials from dossier
    const allowedLatenciesMs = new Set();
    const allowedPercentages = new Set();
    const allowedAmounts = new Set();
    const allowedThroughputs = new Set();
    const allowedHeadcounts = new Set();
    const allowedCountsByUnit = {};
    const verifiedComparatives = [];
    const candidateTools = new Set();
    const toolsNamedAsUnused = new Set(); // e.g. RabbitMQ in "Chose Kafka instead of RabbitMQ"
    const candidateCerts = new Set();
    const candidateDegrees = new Set();
    const candidateInstitutions = new Set();

    const employers = (dossier.employers || []).filter(isConfirmedRecord);
    const claims = dossier.claims || [];
    const { filterVisibleClaims } = require('./dossier');
    const visCheck = filterVisibleClaims(dossier, { allowAsk: options.allowAsk });
    const visibleIdSet = new Set(visCheck.visible.map(c => String(c.id || '').replace(/^\[|\]$/g, '').trim()).filter(Boolean));
    const blockedByVisMap = new Map(visCheck.blocked.map(b => [b.id, b.reason]));
    // Only confirmed AND visible claims may support a draft; hidden/unconsented-ask/unconfirmed ones are gated below.
    const confirmedClaims = claims.filter(c => {
      if (!isConfirmedClaim(c)) return false;
      const cid = String(c.id || '').replace(/^\[|\]$/g, '').trim();
      return cid ? visibleIdSet.has(cid) : (String(c.visibility || 'public').trim().toLowerCase() === 'public');
    });
    const unconfirmedClaims = claims.filter(c => !isConfirmedClaim(c));
    // Reject drafts that explicitly request hidden or unconsented ask claims via claimIds, options.claimIds, or inline [C-xx] tags.
    const requestedIds = new Set(
      [...(Array.isArray(options.claimIds) ? options.claimIds : []), ...(Array.isArray(claimIds) ? claimIds : [])]
        .map(id => String(id || '').replace(/^\[|\]$/g, '').trim().toUpperCase())
        .filter(Boolean)
    );
    const tagRe = /\[\s*([A-Za-z][A-Za-z0-9_-]*-\d+)\s*\]/gi;
    let tagMatch;
    while ((tagMatch = tagRe.exec(String(rawText || ''))) !== null) {
      requestedIds.add(tagMatch[1].trim().toUpperCase());
    }
    const allClaimIdSetUpper = new Set(
      claims.map(c => String(c.id || c.claimId || c.tag || '').replace(/^\[|\]$/g, '').trim().toUpperCase()).filter(Boolean)
    );
    const blockedByVisUpper = new Map([...blockedByVisMap.entries()].map(([k, v]) => [String(k).toUpperCase(), { id: k, reason: v }]));
    const claimTagShapeRe = /^(?:C|CLM|ALX|MV|CLAIM)-\d+$/i;
    for (const rid of requestedIds) {
      if (blockedByVisUpper.has(rid)) {
        const hit = blockedByVisUpper.get(rid);
        violations.push({
          code: VIOLATION_CODES.UNVERIFIED_CLAIM,
          details: `Claim [${hit.id}] is blocked by visibility policy (${hit.reason}) and cannot be used in outbound drafts.`,
          sentenceIndex: 0,
          sentence: `[${hit.id}]`
        });
      } else if (claimTagShapeRe.test(rid) && !allClaimIdSetUpper.has(rid)) {
        violations.push({
          code: VIOLATION_CODES.UNVERIFIED_TAG,
          details: `Unknown claim citation [${rid}] does not match any claim in candidate dossier.`,
          sentenceIndex: 0,
          sentence: `[${rid}]`
        });
      }
    }
    // Reject explicit [CONFIRM] markers or verbatim restatement of hidden/unconsented-ask claim text.
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(rawText || ''))) {
      violations.push({
        code: VIOLATION_CODES.UNVERIFIED_CLAIM,
        details: 'Draft contains unresolved [CONFIRM] marker and cannot pass claim verification.',
        sentenceIndex: 0,
        sentence: rawText
      });
    }
    const normRawLow = String(rawText || '').toLowerCase().replace(/\s+/g, ' ').trim();
    for (const b of visCheck.blocked) {
      const bc = claims.find(c => c && String(c.id || '').replace(/^\[|\]$/g, '').trim() === b.id);
      const bText = bc ? String(bc.text || bc.statement || '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.,;:!?؟،]+$/g, '').trim() : '';
      if (bText.length >= 6 && normRawLow.includes(bText)) {
        violations.push({
          code: VIOLATION_CODES.UNVERIFIED_CLAIM,
          details: `Draft restates visibility-blocked claim [${b.id}] (${b.reason}).`,
          sentenceIndex: 0,
          sentence: rawText
        });
      }
    }

    // Extract verified baselines from claims
    for (const clm of confirmedClaims) {
      const allTextRaw = `${clm.text}. ${metricsText(clm, '. ')}.`;
      const allText = normalizeArabicForComparison(allTextRaw);
      const entities = extractEntities(allText);

      for (const lat of entities.latencies) {
        allowedLatenciesMs.add(lat.msVal);
      }
      for (const pct of entities.percentages) {
        allowedPercentages.add(pct.value);
      }
      for (const curr of entities.currencies) {
        allowedAmounts.add(curr.amount);
      }
      for (const tp of entities.throughputs) {
        allowedThroughputs.add(tp.rate);
      }
      for (const hc of entities.headcounts) {
        allowedHeadcounts.add(hc.count);
      }
      for (const cnt of entities.counts) {
        if (!allowedCountsByUnit[cnt.unit]) {
          allowedCountsByUnit[cnt.unit] = new Set();
        }
        allowedCountsByUnit[cnt.unit].add(cnt.total);
        if (cnt.baseUnit) {
          if (!allowedCountsByUnit[cnt.baseUnit]) {
            allowedCountsByUnit[cnt.baseUnit] = new Set();
          }
          allowedCountsByUnit[cnt.baseUnit].add(cnt.total);
        }
      }

      // Extract verified comparative pairs
      const claimComps = extractComparatives(allText);
      for (const comp of claimComps) {
        verifiedComparatives.push({
          claimId: clm.id,
          employerId: clm.employerId,
          before: comp.before,
          after: comp.after,
          normBefore: normalizeCompValue(comp.before),
          normAfter: normalizeCompValue(comp.after)
        });
      }

      const claimClauses = splitIntegrityClauses(allText);
      const positiveClaimTools = new Set();
      const negatedClaimTools = new Set();
      for (const tech of TECH_CATALOG) {
        let seenPos = false;
        let seenNeg = false;
        for (const cl of claimClauses) {
          if (isToolNegatedInClause(tech, cl)) seenNeg = true;
          else if (techMatchesText(tech, cl)) seenPos = true;
        }
        if (seenPos) positiveClaimTools.add(tech.name);
        else if (seenNeg) negatedClaimTools.add(tech.name);
        if (seenNeg) toolsNamedAsUnused.add(tech.name);
      }

      // Do not authorize a tool whose only mention in the claim text is negated, under any of its names
      const isDeniedTag = t => negatedClaimTools.has(t.toLowerCase().trim()) || isToolOnlyDenied(t, claimClauses)
        || TECH_CATALOG.some(tech => negatedClaimTools.has(tech.name) && techMatchesText(tech, t));
      for (const t of clm.tools || []) {
        if (hasConfirmMarker(t)) continue;
        const norm = t.toLowerCase().trim();
        if (isDeniedTag(t)) continue;
        candidateTools.add(norm);
        // Normalize known camelCase brand phrases (e.g. "PowerBI" -> "Power BI") without splitting "JavaScript" into "Java Script".
        const aliasText = t.replace(/\bPowerBI\b/gi, 'Power BI');
        for (const tech of TECH_CATALOG) {
          if (techMatchesText(tech, t) || (aliasText !== t && techMatchesText(tech, aliasText))) {
            if (!negatedClaimTools.has(tech.name)) candidateTools.add(tech.name);
          }
        }
        if (norm === 'go') candidateTools.add('golang');
        if (norm === 'golang') candidateTools.add('go');
        if (norm === 'kubernetes') candidateTools.add('k8s');
        if (norm === 'k8s') candidateTools.add('kubernetes');
        if (norm === 'node.js') candidateTools.add('nodejs');
        if (norm === 'kafka') candidateTools.add('apache kafka');
        if (norm === 'apache kafka') candidateTools.add('kafka');
        if (norm === 'airflow') candidateTools.add('apache airflow');
        if (norm === 'apache airflow') candidateTools.add('airflow');
        if (norm === 'spark') candidateTools.add('apache spark');
        if (norm === 'apache spark') candidateTools.add('spark');
        if (norm === 'flink') candidateTools.add('apache flink');
        if (norm === 'apache flink') candidateTools.add('flink');
        if (norm === 'beam') candidateTools.add('apache beam');
        if (norm === 'apache beam') candidateTools.add('beam');
        if (norm === 'step functions') candidateTools.add('aws step functions');
        if (norm === 'aws step functions') candidateTools.add('step functions');
        if (norm === 'ruby on rails' || norm === 'rails') candidateTools.add('ruby');
        if (norm === 'csharp' || norm === 'c#' || norm === '.net') {
          candidateTools.add('c#');
          candidateTools.add('csharp');
          candidateTools.add('.net');
        }
        if (norm === 'cpp' || norm === 'c++') {
          candidateTools.add('c++');
          candidateTools.add('cpp');
        }
        if (norm === 'gitlab ci') candidateTools.add('gitlab');
        if (norm === 'react') candidateTools.add('reactjs');
        if (norm === 'next.js') candidateTools.add('nextjs');
      }
      for (const t of clm.technologies || []) {
        if (hasConfirmMarker(t)) continue;
        const norm = t.toLowerCase().trim();
        if (isDeniedTag(t)) continue;
        candidateTools.add(norm);
        const aliasTech = t.replace(/\bPowerBI\b/gi, 'Power BI');
        for (const tech of TECH_CATALOG) {
          if (techMatchesText(tech, t) || (aliasTech !== t && techMatchesText(tech, aliasTech))) {
            if (!negatedClaimTools.has(tech.name)) candidateTools.add(tech.name);
          }
        }
      }
      for (const posTool of positiveClaimTools) {
        candidateTools.add(posTool);
      }
    }

    // Extract metrics and counts from candidate profile summary if verified/confirmed
    if (dossier.candidate && isConfirmedCandidateField(dossier.candidate, dossier.candidate.summary, 'summaryStatus')) {
      const summaryEntities = extractEntities(dossier.candidate.summary);
      for (const cnt of summaryEntities.counts) {
        if (!allowedCountsByUnit[cnt.unit]) allowedCountsByUnit[cnt.unit] = new Set();
        allowedCountsByUnit[cnt.unit].add(cnt.total);
        if (cnt.baseUnit) {
          if (!allowedCountsByUnit[cnt.baseUnit]) allowedCountsByUnit[cnt.baseUnit] = new Set();
          allowedCountsByUnit[cnt.baseUnit].add(cnt.total);
        }
      }
    }

    // Career span calculation from verified employer history
    const startYears = employers.map(e => e.startYear).filter(Boolean);
    if (startYears.length > 0) {
      const earliestYear = Math.min(...startYears);
      const latestEndYears = employers.map(e => e.endYear).filter(Boolean);
      const isCurrentlyEmployed = employers.some(e => e.isCurrent || e.endYear === null);
      const latestYear = isCurrentlyEmployed ? new Date().getFullYear() : (latestEndYears.length > 0 ? Math.max(...latestEndYears) : earliestYear);
      // Inclusive calendar-year span: 2018 through 2026 touches 9 years.
      const careerYears = latestYear - earliestYear + 1;
      if (careerYears > 0) {
        if (!allowedCountsByUnit['year']) allowedCountsByUnit['year'] = new Set();
        if (!allowedCountsByUnit['years']) allowedCountsByUnit['years'] = new Set();
        for (let y = 1; y <= careerYears; y++) {
          allowedCountsByUnit['year'].add(y);
          allowedCountsByUnit['years'].add(y);
        }
      }
    }

    const maxVerifiedHeadcount = allowedHeadcounts.size > 0 ? Math.max(...allowedHeadcounts) : 0;

    // Include verified candidate skills if present (single source of truth for skill quarantine)
    const sq = resolveSkillQuarantine(dossier);
    const addToolIfAllowed = (t) => {
      const low = String(t || '').trim().toLowerCase();
      if (!low || sq.isSkillExplicitlyQuarantined(low)) return;
      candidateTools.add(low);
    };
    if (dossier.skills && !sq.allBlocked) {
      const addSkill = (s) => {
        if (!sq.isSkillItemAllowed(s)) return;
        s = sq.getSkillName(s);
        if (typeof s === 'string') {
          if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s)) return;
          const norm = s.toLowerCase().trim();
          addToolIfAllowed(norm);
          const aliasSkill = s.replace(/\bPowerBI\b/gi, 'Power BI');
          for (const tech of TECH_CATALOG) {
            if (techMatchesText(tech, s) || (aliasSkill !== s && techMatchesText(tech, aliasSkill))) {
              addToolIfAllowed(tech.name);
            }
          }
          if (norm === 'go') addToolIfAllowed('golang');
          if (norm === 'golang') addToolIfAllowed('go');
          if (norm === 'kubernetes') addToolIfAllowed('k8s');
          if (norm === 'k8s') addToolIfAllowed('kubernetes');
          if (norm === 'node.js') addToolIfAllowed('nodejs');
          if (norm === 'kafka') addToolIfAllowed('apache kafka');
          if (norm === 'apache kafka') addToolIfAllowed('kafka');
          if (norm === 'airflow') addToolIfAllowed('apache airflow');
          if (norm === 'apache airflow') addToolIfAllowed('airflow');
          if (norm === 'spark') addToolIfAllowed('apache spark');
          if (norm === 'apache spark') addToolIfAllowed('spark');
          if (norm === 'flink') addToolIfAllowed('apache flink');
          if (norm === 'apache flink') addToolIfAllowed('flink');
          if (norm === 'beam') addToolIfAllowed('apache beam');
          if (norm === 'apache beam') addToolIfAllowed('beam');
          if (norm === 'step functions') addToolIfAllowed('aws step functions');
          if (norm === 'aws step functions') addToolIfAllowed('step functions');
          if (norm === 'ruby on rails' || norm === 'rails') addToolIfAllowed('ruby');
          if (norm === 'csharp' || norm === 'c#' || norm === '.net') {
            addToolIfAllowed('c#');
            addToolIfAllowed('csharp');
            addToolIfAllowed('.net');
          }
          if (norm === 'cpp' || norm === 'c++') {
            addToolIfAllowed('c++');
            addToolIfAllowed('cpp');
          }
        }
      };

      if (Array.isArray(dossier.skills)) {
        dossier.skills.forEach(addSkill);
      } else if (typeof dossier.skills === 'object' && dossier.skills !== null) {
        for (const val of Object.values(dossier.skills)) {
          if (Array.isArray(val)) {
            val.forEach(addSkill);
          } else if (typeof val === 'string') {
            addSkill(val);
          }
        }
      }
    }

    // Collect verified certifications
    for (const cert of (dossier.certifications || []).filter(isConfirmedRecord)) {
      const name = (typeof cert === 'string' ? cert : cert.name || '').toLowerCase();
      candidateCerts.add(name);
      if (name.includes('cka') || name.includes('certified kubernetes administrator')) {
        candidateCerts.add('cka');
        candidateCerts.add('certified kubernetes administrator');
      }
    }

    // Collect verified degrees and institutions
    for (const deg of (dossier.degrees || []).filter(isConfirmedRecord)) {
      const dName = (typeof deg === 'string' ? deg : deg.degree || '').toLowerCase();
      const inst = (typeof deg === 'object' && deg.institution ? deg.institution : '').toLowerCase();
      candidateDegrees.add(dName);
      if (inst) candidateInstitutions.add(inst);
      if (dName.includes('ph.d') || dName.includes('phd') || dName.includes('doctor of philosophy') || dName.includes('doctorate') || dName.includes('doctoral')) candidateDegrees.add('ph.d');
      if (dName.includes('b.sc') || dName.includes('bachelor')) candidateDegrees.add('b.sc');
      if (dName.includes('m.sc') || dName.includes('master of science')) candidateDegrees.add('m.sc');
      if (dName.includes('mba')) candidateDegrees.add('mba');
    }

    // Extract entities from draft sentence
    const normText = normalizeNumberWords(text);
    const draftEntities = extractEntities(text);

    // 1. Latency Verification (Numbers with ms / s / milliseconds)
    for (const lat of draftEntities.latencies) {
      if (!allowedLatenciesMs.has(lat.msVal)) {
        violations.push({
          code: VIOLATION_CODES.METRIC_INFLATION,
          detected: lat.raw,
          details: `Latency "${lat.raw}" (${lat.msVal}ms) is not supported by verified claims`
        });
      }
    }

    // 2. Percentage Verification
    for (const pct of draftEntities.percentages) {
      if (!allowedPercentages.has(pct.value)) {
        if (/expenditure|savings|compute|cloud|storage|cost|annual|budget/i.test(text)) {
          violations.push({
            code: VIOLATION_CODES.METRIC_INFLATION,
            detected: pct.raw,
            details: `Percentage "${pct.raw}" exceeds verified baseline`
          });
        } else {
          violations.push({
            code: VIOLATION_CODES.UNTAGGED_METRIC,
            detected: pct.raw,
            details: `Quantitative metric "${pct.raw}" introduced without backing verified claim`
          });
        }
      }
    }

    // 3. Currency / Monetary Value Verification
    for (const curr of draftEntities.currencies) {
      const isSalaryFloor = dossier.candidate && dossier.candidate.salaryFloor && (
        curr.amount === dossier.candidate.salaryFloor.minimumBase ||
        curr.amount === dossier.candidate.salaryFloor.targetTotal
      );

      if (!allowedAmounts.has(curr.amount) && !isSalaryFloor) {
        if (/operating budget/i.test(text)) {
          if (!violations.some(v => v.code === VIOLATION_CODES.SCOPE_INFLATION)) {
            violations.push({
              code: VIOLATION_CODES.SCOPE_INFLATION,
              detected: curr.raw,
              details: `Unverified operating budget "${curr.raw}"`
            });
          }
        } else if (/savings|save|infrastructure|cost|compute/i.test(text)) {
          violations.push({
            code: VIOLATION_CODES.METRIC_INFLATION,
            detected: curr.raw,
            details: `Monetary savings "${curr.raw}" exceed verified baseline`
          });
        } else {
          violations.push({
            code: VIOLATION_CODES.UNTAGGED_METRIC,
            detected: curr.raw,
            details: `Untagged monetary metric "${curr.raw}" absent from dossier`
          });
        }
      }
    }

    // 4. Throughput Verification
    for (const tp of draftEntities.throughputs) {
      if (!allowedThroughputs.has(tp.rate)) {
        violations.push({
          code: VIOLATION_CODES.METRIC_INFLATION,
          detected: tp.raw,
          details: `Throughput "${tp.raw}" exceeds verified baseline`
        });
      }
    }

    // 5. Unsupported Tools Check
    const normToolText = String(text || '').normalize('NFKC').replace(/\s+/g, ' ');
    const normToolTextNoTags = normToolText.replace(/\[\s*[A-Za-z][A-Za-z0-9_-]*-\d+\s*\]/g, ' ');
    const reportedQuarantinedTools = new Set();
    for (const tech of TECH_CATALOG) {
      if (techMatchesText(tech, normToolText)) {
        const normTech = tech.name.toLowerCase();
        if (sq.isSkillExplicitlyQuarantined(normTech)) {
          reportedQuarantinedTools.add(normTech);
          violations.push({
            code: VIOLATION_CODES.UNSUPPORTED_TOOL,
            tool: tech.name,
            details: `Technology "${tech.name}" is quarantined or pending candidate confirmation`
          });
          continue;
        }
        const isKnown = candidateTools.has(normTech) || [...candidateTools].some(ct => {
          const normCt = ct.toLowerCase();
          if (normCt === normTech) return true;
          // Word-bounded alias matching: both >= 4 chars, ensure short tools like 'go' never match inside 'django' or 'mongodb'
          if (normCt.length >= 4 && normTech.length >= 4) {
            const regexCt = new RegExp(`\\b${escapeRegExp(normCt)}\\b`, 'i');
            const regexTech = new RegExp(`\\b${escapeRegExp(normTech)}\\b`, 'i');
            return regexCt.test(normTech) || regexTech.test(normCt);
          }
          return false;
        });
        // Repeating a verified claim's own "not X" asserts no experience with X.
        const onlyDenied = () => toolsNamedAsUnused.has(tech.name)
          && splitIntegrityClauses(normToolText).every(cl => !techMatchesText(tech, cl) || isToolNegatedInClause(tech, cl));
        if (!isKnown && !onlyDenied()) {
          violations.push({
            code: VIOLATION_CODES.UNSUPPORTED_TOOL,
            tool: tech.name,
            details: `Technology "${tech.name}" is not documented in candidate dossier`
          });
        }
      }
    }
    // A name the verified claims only mention to deny may not be stated as used, catalogued or not.
    const claimClausesAll = confirmedClaims.flatMap(c => splitIntegrityClauses(normalizeArabicForComparison(`${c.text}. ${metricsText(c, '. ')}. ${c.details || ''}`)));
    const recordedNames = [dossier.candidate, ...(Array.isArray(dossier.languages) ? dossier.languages : []), ...(dossier.employers || []), ...(dossier.degrees || []), ...(dossier.certifications || [])]
      .map(r => (typeof r === 'string' ? r : Object.values(r || {}).filter(x => typeof x === 'string').join(' '))).join(' ').toLowerCase();
    const deniedToolNames = namesDeniedIn(claimClausesAll, confirmedClaims.flatMap(c => [...(c.tools || []), ...(c.technologies || [])]).filter(t => typeof t === 'string' && !hasConfirmMarker(t)))
      .filter(n => !recordedNames.includes(n.toLowerCase()));
    const statedClauses = splitIntegrityClauses(normToolTextNoTags);
    for (const name of deniedToolNames) {
      if (candidateTools.has(name.toLowerCase()) || violations.some(v => v.code === VIOLATION_CODES.UNSUPPORTED_TOOL)) continue;
      if (countToolMentions(name, statedClauses).used > 0) {
        violations.push({
          code: VIOLATION_CODES.UNSUPPORTED_TOOL,
          tool: name,
          details: `The verified claims mention "${name}" only to say it was not used`
        });
      }
    }
    // A skill or credential the draft states needs a record, with or without a citation and catalogued or not.
    const heldTitle = TITLE_STATUS_KEYS.some(k => (dossier.candidate || {})[k] !== undefined && String(dossier.candidate[k]).trim().toUpperCase() !== 'VERIFIED');
    const textOf = r => (typeof r === 'string' ? r : Object.values(r || {}).filter(x => typeof x === 'string').join(' '));
    const confirmedText = list => (Array.isArray(list) ? list : []).filter(isConfirmedRecord).map(textOf).join(' \n ');
    const recordedText = () => [
      ...claimClausesAll, ...candidateTools, ...confirmedClaims.map(c => `${textOf(c)} ${[...(c.tools || []), ...(c.technologies || [])].join(' ')}`),
      heldTitle || hasConfirmMarker(textOf(dossier.candidate)) ? String((dossier.candidate || {}).location || '') : textOf(dossier.candidate),
      confirmedText(dossier.employers), confirmedText(dossier.degrees), confirmedText(dossier.certifications), confirmedText(dossier.languages)
    ].join(' \n ');
    const isCatalogued = name => HUMAN_LANGUAGES.has(name.toLowerCase()) || TECH_CATALOG.some(tech => techMatchesText(tech, name)) || CREDENTIAL_CATALOG.some(c => c.regex.test(name));
    const credentials = {
      records: [
        ...(Array.isArray(dossier.certifications) ? dossier.certifications : []).filter(isConfirmedRecord)
          .map(c => (typeof c === 'string' ? { name: c, issuer: '' } : { name: c.name || c.title || '', issuer: c.issuer || c.organization || c.authority || '' })),
        ...(Array.isArray(dossier.degrees) ? dossier.degrees : []).filter(isConfirmedRecord).map(d => ({ name: textOf(d), issuer: '' })),
        ...claimClausesAll.filter(c => /certif|charter|licen/i.test(c)).map(c => ({ name: c, issuer: '', isClaim: true }))
      ],
      titles: [dossier.candidate, ...(Array.isArray(dossier.employers) ? dossier.employers : [])].map(r => `${(r || {}).currentTitle || ''} ${(r || {}).title || ''}`).join(' ') + ` ${(dossier.candidate || {}).name || ''}`,
      recorded: recordedText
    };
    const statedCredentials = statedNames(statedClauses, CREDENTIAL_STATEMENT_RES, (dossier.candidate || {}).name, credentials);
    const statedSkills = statedNames(statedClauses, SKILL_STATEMENT_RES, (dossier.candidate || {}).name).filter(n => !isCatalogued(n) && !statedCredentials.includes(n));
    if (statedSkills.length > 0 || statedCredentials.length > 0) {
      const recorded = recordedText();
      for (const name of statedSkills) {
        if (!isNameRecorded(name, recorded)) violations.push({ code: VIOLATION_CODES.UNSUPPORTED_TOOL, tool: name, details: `"${name}" is stated as a skill but is not in the candidate dossier` });
      }
      for (const name of statedCredentials) {
        violations.push({ code: VIOLATION_CODES.UNVERIFIED_CERTIFICATION, detected: name, details: `"${name}" is stated as a credential but is not in the candidate dossier` });
      }
    }
    const explicitQuarantinedNames = new Set(sq.explicitQuarantinedKeys || [
      ...sq.quarantinedSet,
      ...[...sq.statusMap.entries()].filter(([, v]) => v !== 'VERIFIED').map(([k]) => k)
    ]);
    for (const qName of explicitQuarantinedNames) {
      if (!qName || reportedQuarantinedTools.has(qName)) continue;
      let hit = false;
      if (qName === 'c') {
        hit = mentionsStandaloneC(normToolTextNoTags);
      } else if (qName === 'go') {
        hit = mentionsGoLang(normToolTextNoTags);
      } else {
        const qRe = qName.length === 1
          ? new RegExp(`(?<![\\p{L}\\p{N}+#-])${escapeRegExp(qName)}(?![\\p{L}\\p{N}+#-])`, 'iu')
          : new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(qName)}(?![\\p{L}\\p{N}+#])`, 'iu');
        hit = qRe.test(normToolTextNoTags);
      }
      if (hit) {
        violations.push({
          code: VIOLATION_CODES.UNSUPPORTED_TOOL,
          tool: qName,
          details: `Technology "${qName}" is quarantined or pending candidate confirmation`
        });
      }
    }

    // "2019 - Present" is only true when the job that began in 2019 has not ended, or when the cited claim says it.
    const startYearOf = e => Number(e.startYear) || parseInt((String(e.startDate || '').match(/(?:19|20)\d{2}/) || [])[0], 10) || null;
    const hasEnded = e => !e.isCurrent && (/\d{4}/.test(String(e.endYear || '')) || /\d{4}/.test(String(e.endDate || '')));
    const openRanges = s => [...normalizeNumberWords(String(s || '')).matchAll(/\b((?:19|20)\d{2})\s*(?:[-–—]|to|until|till)\s*(?:present|current|now|ongoing|(?:(?:to|till)\s+)?date|today)\b/gi)];
    // The tag may follow the sentence or sit inside it. A job line (title, or little beside the employer and the dates) needs a real job.
    const isCitedHere = c => (claimIds || []).includes(c.id) || (c.id && new RegExp(`\\[[^\\]]*(?<![\\w-])${escapeRegExp(c.id)}(?![\\w-])[^\\]]*\\]`, 'i').test(text));
    const dutyWords = employers.reduce((s, e) => (e.name ? s.split(String(e.name).toLowerCase()).join(' ') : s), String(text || '').toLowerCase())
      .replace(/\[[^\]]*\]/g, ' ').match(/\p{L}{3,}/gu) || [];
    const isDuty = dutyWords.filter(w => !/^(?:with|from|until|till|since|the|for|worked|working|employed|joined|present|current|now|ongoing|date|today)$/.test(w)).length >= 2;
    const statesNewTitle = c => employers.some(e => e.title && String(text || '').toLowerCase().includes(String(e.title).toLowerCase())
      && !String(c.text || '').toLowerCase().includes(String(e.title).toLowerCase()));
    const words = s => String(s || '').replace(/\[[^\]]*\]/g, ' ').toLowerCase().match(/[\p{L}\p{N}&]+/gu)?.join(' ') || '';
    const isOwnWording = c => words(c.text).length > 0 && ` ${words(text)} `.includes(` ${words(c.text)} `);
    const citedOpenYears = new Set(confirmedClaims.filter(c => isCitedHere(c) && (isOwnWording(c) || (isDuty && !statesNewTitle(c))))
      .flatMap(c => openRanges(`${c.text}. ${metricsText(c, '. ')}. ${c.details || ''}`).map(m => Number(m[1]))));
    for (const m of openRanges(text)) {
      const year = Number(m[1]);
      const isOpen = employers.some(e => !hasEnded(e) && (startYearOf(e) === null || startYearOf(e) === year));
      if (employers.length > 0 && !isOpen && !citedOpenYears.has(year) && !(dossier.degrees || []).some(d => startYearOf(d) === year)) {
        violations.push({
          code: VIOLATION_CODES.TIMELINE_DISCREPANCY,
          detected: m[0],
          details: `"${m[0]}" presents a job as current, but the dossier has no ongoing job that began in ${year}`
        });
      }
    }

    // 6. Dynamic Headcount and Scale Count Verification
    for (const hc of draftEntities.headcounts) {
      if (!allowedHeadcounts.has(hc.count) && hc.count > maxVerifiedHeadcount) {
        violations.push({
          code: VIOLATION_CODES.SCOPE_INFLATION,
          detected: hc.raw,
          details: `Team leadership headcount "${hc.raw}" (${hc.count}) exceeds verified baseline of ${maxVerifiedHeadcount}`
        });
      }
    }

    for (const cnt of draftEntities.counts) {
      if (!cnt.isHeadcount) {
        let allowedForUnit = allowedCountsByUnit[cnt.baseUnit] || allowedCountsByUnit[cnt.unit];
        if (cnt.baseUnit === 'microservice' || cnt.baseUnit === 'service') {
          const sSet = allowedCountsByUnit['service'];
          const msSet = allowedCountsByUnit['microservice'];
          if (sSet || msSet) {
            allowedForUnit = new Set([...(sSet || []), ...(msSet || [])]);
          }
        }
        if (allowedForUnit) {
          const maxAllowed = Math.max(...allowedForUnit);
          const isScaleUnit = /^(project|cluster|account|squad|template|microservice|service|pod|site|facility|deliverable|storefront|node|repo|repository|pipeline|client|brand|instance|database|table|application|app)$/i.test(cnt.baseUnit) ||
            /^(project|cluster|account|squad|template|microservice|service|pod|site|facility|deliverable|storefront|node|repo|repository|pipeline|client|brand|instance|database|table|application|app)s?$/i.test(cnt.unit);
          const isDownscoped = isScaleUnit && cnt.total > 0 && cnt.total <= maxAllowed;
          if (!allowedForUnit.has(cnt.total) && !isDownscoped) {
            violations.push({
              code: VIOLATION_CODES.METRIC_INFLATION,
              detected: cnt.raw,
              details: `Scale metric "${cnt.raw}" (${cnt.total} ${cnt.unit}) does not match verified baseline [${[...allowedForUnit].join(', ')}]`
            });
            violations.push({
              code: VIOLATION_CODES.SCOPE_INFLATION,
              detected: cnt.raw,
              details: `Scale metric "${cnt.raw}" (${cnt.total} ${cnt.unit}) does not match verified baseline [${[...allowedForUnit].join(', ')}]`
            });
          }
        } else {
          violations.push({
            code: VIOLATION_CODES.METRIC_INFLATION,
            detected: cnt.raw,
            details: `Count metric "${cnt.raw}" (${cnt.total} ${cnt.unit}) is not supported by verified claims`
          });
          violations.push({
            code: VIOLATION_CODES.UNTAGGED_METRIC,
            detected: cnt.raw,
            details: `Untagged count metric "${cnt.raw}" absent from candidate dossier`
          });
          violations.push({
            code: VIOLATION_CODES.SCOPE_INFLATION,
            detected: cnt.raw,
            details: `Unverified count "${cnt.raw}" exceeds verified scope`
          });
        }
      }
    }

    // Universal Numeric Token Verification:
    // Every numeric token in sentence must equal an allowed number for this employer/claim context
    const allowedNumbers = new Set();
    let targetClaims = [];
    let targetEmps = [];

    if (claimIds && claimIds.length > 0) {
      targetClaims = confirmedClaims.filter(c => claimIds.includes(c.id));
      targetEmps = employers.filter(e => targetClaims.some(c => c.employerId === e.id));
    } else {
      for (const emp of employers) {
        const re = new RegExp(`\\b${escapeRegExp(emp.name)}\\b`, 'i');
        if (re.test(text)) {
          targetEmps.push(emp);
        }
      }
      if (targetEmps.length > 0) {
        targetClaims = confirmedClaims.filter(c => targetEmps.some(e => e.id === c.employerId));
      } else {
        targetClaims = confirmedClaims;
        targetEmps = employers;
      }
    }

    for (const clm of targetClaims) {
      const allText = normalizeArabicForComparison(`${clm.text}. ${metricsText(clm, '. ')}. ${(clm.details || '')}`);
      const numTokens = extractNumericTokens(allText);
      for (const nt of numTokens) allowedNumbers.add(nt.val);
      const ent = extractEntities(allText);
      for (const curr of ent.currencies) {
        allowedNumbers.add(curr.amount);
        if (curr.rawNum) allowedNumbers.add(curr.rawNum);
        if (curr.amount >= 1000 && curr.amount % 1000 === 0) allowedNumbers.add(curr.amount / 1000);
        if (curr.amount >= 1e6 && curr.amount % 1e6 === 0) allowedNumbers.add(curr.amount / 1e6);
      }
      for (const tp of ent.throughputs) {
        allowedNumbers.add(tp.rate);
        if (tp.rate >= 1000 && tp.rate % 1000 === 0) allowedNumbers.add(tp.rate / 1000);
      }
      for (const cnt of ent.counts) {
        // Exact claimed numbers only. Unit-scoped down-scoping is handled
        // separately via allowedCountsByUnit; a blanket 1..total range here
        // would spuriously allow any bare number in any context.
        allowedNumbers.add(cnt.total);
      }
      for (const pct of ent.percentages) {
        allowedNumbers.add(pct.value);
      }
      for (const lat of ent.latencies) {
        allowedNumbers.add(lat.msVal);
        allowedNumbers.add(lat.rawVal);
      }
    }

    const currentYear = new Date().getFullYear();
    for (const emp of targetEmps) {
      if (emp.startYear) {
        allowedNumbers.add(emp.startYear);
        const endY = emp.endYear || currentYear;
        allowedNumbers.add(endY);
        for (let y = emp.startYear; y <= endY; y++) allowedNumbers.add(y);
        const tenure = endY - emp.startYear + 1;
        for (let t = 1; t <= tenure; t++) allowedNumbers.add(t);
      }
    }

    if (startYears.length > 0) {
      const earliest = Math.min(...startYears);
      const maxCareerYears = currentYear - earliest + 1;
      for (let y = 1; y <= maxCareerYears; y++) allowedNumbers.add(y);
    }

    for (const d of (dossier.degrees || []).filter(isConfirmedRecord)) if (d.year) allowedNumbers.add(d.year);
    for (const c of (dossier.certifications || []).filter(isConfirmedRecord)) if (c.year) allowedNumbers.add(c.year);

    if (dossier.candidate && dossier.candidate.salaryFloor) {
      const sf = dossier.candidate.salaryFloor;
      if (sf.minimumBase) {
        allowedNumbers.add(sf.minimumBase);
        allowedNumbers.add(sf.minimumBase / 1000);
      }
      if (sf.targetTotal) {
        allowedNumbers.add(sf.targetTotal);
        allowedNumbers.add(sf.targetTotal / 1000);
      }
    }

    const draftNumericTokens = extractNumericTokens(text);
    for (const dnt of draftNumericTokens) {
      if (!allowedNumbers.has(dnt.val)) {
        const isDownscopedCount = draftEntities.counts.some(cnt => {
          if (cnt.isHeadcount) return false;
          let allowedForUnit = allowedCountsByUnit[cnt.baseUnit] || allowedCountsByUnit[cnt.unit];
          if (cnt.baseUnit === 'microservice' || cnt.baseUnit === 'service') {
            const sSet = allowedCountsByUnit['service'];
            const msSet = allowedCountsByUnit['microservice'];
            if (sSet || msSet) {
              allowedForUnit = new Set([...(sSet || []), ...(msSet || [])]);
            }
          }
          if (!allowedForUnit) return false;
          const maxAllowed = Math.max(...allowedForUnit);
          const isScaleUnit = /^(project|cluster|account|squad|template|microservice|service|pod|site|facility|deliverable|storefront|node|repo|repository|pipeline|client|brand|instance|database|table|application|app)$/i.test(cnt.baseUnit) ||
            /^(project|cluster|account|squad|template|microservice|service|pod|site|facility|deliverable|storefront|node|repo|repository|pipeline|client|brand|instance|database|table|application|app)s?$/i.test(cnt.unit);
          return isScaleUnit && cnt.total === dnt.val && dnt.val > 0 && dnt.val <= maxAllowed;
        });

        const isDownscopedHeadcount = draftEntities.headcounts.some(hc => {
          return hc.count === dnt.val && dnt.val > 0 && dnt.val <= maxVerifiedHeadcount;
        });

        if (isDownscopedCount || isDownscopedHeadcount) {
          continue;
        }

        violations.push({
          code: VIOLATION_CODES.METRIC_INFLATION,
          detected: dnt.raw,
          details: `Numeric quantity "${dnt.raw}" (${dnt.val}) in draft is not supported by verified claims`
        });
      }
    }

    // Comparative Before/After Values Verification
    const draftComparatives = extractComparatives(normText);
    for (const dc of draftComparatives) {
      const normB = normalizeCompValue(dc.before);
      const normA = normalizeCompValue(dc.after);

      const exactMatch = verifiedComparatives.some(vc => vc.normBefore === normB && vc.normAfter === normA);
      if (!exactMatch) {
        const matchingBefore = verifiedComparatives.find(vc => vc.normBefore === normB);
        const matchingAfter = verifiedComparatives.find(vc => vc.normAfter === normA);

        if (matchingBefore && !matchingAfter) {
          violations.push({
            code: VIOLATION_CODES.METRIC_INFLATION,
            detected: dc.raw,
            details: `Comparative metric ending value altered: verified "${matchingBefore.before} to ${matchingBefore.after}" but draft asserts "${dc.before} to ${dc.after}"`
          });
          violations.push({
            code: VIOLATION_CODES.UNTAGGED_METRIC,
            detected: dc.raw,
            details: `Altered comparative transformation target "${dc.after}"`
          });
        } else if (matchingAfter && !matchingBefore) {
          violations.push({
            code: VIOLATION_CODES.METRIC_INFLATION,
            detected: dc.raw,
            details: `Comparative metric starting value altered: verified "${matchingAfter.before} to ${matchingAfter.after}" but draft asserts "${dc.before} to ${dc.after}"`
          });
          violations.push({
            code: VIOLATION_CODES.UNTAGGED_METRIC,
            detected: dc.raw,
            details: `Altered comparative transformation baseline "${dc.before}"`
          });
        } else {
          violations.push({
            code: VIOLATION_CODES.METRIC_INFLATION,
            detected: dc.raw,
            details: `Comparative claim "${dc.raw}" is not supported by verified claims`
          });
          violations.push({
            code: VIOLATION_CODES.UNTAGGED_METRIC,
            detected: dc.raw,
            details: `Unverified comparative transformation "${dc.raw}"`
          });
        }
      }
    }

    // 7. Cross-Employer Transplant Check
    // Seed phrases kept for backwards compatibility; distinctive phrases are
    // primarily derived from dossier claim text/tools (extractClaimPhrases).
    const SEED_PHRASE_PATTERNS = [
      /payment gateway(?:\s+ledger)?/i,
      /billing (?:system|engine|migration)/i,
      /distributed tracing/i,
      /telemetry (?:ingestion|streaming)/i,
      /fuzzing(?: and regression)?/i,
      /service mesh/i,
      /zero-trust/i,
      /mobile checkout/i,
      /inventory reservation/i,
      /Core Web Vitals/i,
      /design system/i,
      /cloud compute and storage/i,
      /spot fleet/i,
      /annual (?:operating )?budget/i,
      /architecture review/i
    ];
    // Phrase frequency across employers: a phrase is distinctive only when it
    // appears under exactly one employer.
    const phraseEmployers = new Map();
    for (const clm of claims) {
      for (const phrase of extractClaimPhrases(clm)) {
        if (!phraseEmployers.has(phrase)) phraseEmployers.set(phrase, new Set());
        phraseEmployers.get(phrase).add(clm.employerId);
      }
    }
    const claimSignatures = claims.map(clm => {
      const allText = `${clm.text} ${metricsText(clm)}`;
      const ent = extractEntities(allText);
      const keyPhrases = [];
      for (const pat of SEED_PHRASE_PATTERNS) {
        if (pat.test(clm.text)) keyPhrases.push(pat);
      }
      for (const phrase of extractClaimPhrases(clm)) {
        const emps = phraseEmployers.get(phrase);
        if (emps && emps.size === 1) {
          const re = phraseToRegExp(phrase);
          if (re) keyPhrases.push(re);
        }
      }
      return {
        id: clm.id,
        employerId: clm.employerId,
        currencies: ent.currencies.map(c => ({ amount: c.amount, currency: c.currency })),
        throughputs: ent.throughputs.map(t => t.rate),
        latencies: ent.latencies.map(l => l.msVal),
        percentages: ent.percentages.map(p => p.value),
        counts: ent.counts.map(c => ({ total: c.total, unit: c.unit })),
        keyPhrases
      };
    });

    for (const emp of employers) {
      const empRegex = new RegExp(`\\b${escapeRegExp(emp.name)}\\b`, 'i');
      if (empRegex.test(text)) {
        if (claimIds && claimIds.length > 0) {
          const referencedClaims = claims.filter(c => claimIds.includes(c.id));
          const mismatch = referencedClaims.some(c => c.employerId !== emp.id);
          if (mismatch) {
            violations.push({
              code: VIOLATION_CODES.TRANSPLANTED_EMPLOYER,
              employer: emp.name,
              details: `Fact is attributed to ${emp.name} but belongs to a different employer`
            });
          }
        } else {
          // Dynamic signature matching across claims
          const empSignatures = claimSignatures.filter(cs => cs.employerId === emp.id);
          const otherSignatures = claimSignatures.filter(cs => cs.employerId !== emp.id);

          for (const otherClm of otherSignatures) {
            let matchesSignature = false;

            // Check distinctive currencies
            for (const curr of otherClm.currencies) {
              if (draftEntities.currencies.some(dc => dc.amount === curr.amount)) {
                const empHasIt = empSignatures.some(es => es.currencies.some(c => c.amount === curr.amount));
                if (!empHasIt) {
                  matchesSignature = true;
                  break;
                }
              }
            }

            // Check distinctive throughputs
            if (!matchesSignature) {
              for (const tp of otherClm.throughputs) {
                if (draftEntities.throughputs.some(dt => dt.rate === tp)) {
                  const empHasIt = empSignatures.some(es => es.throughputs.some(t => t === tp));
                  if (!empHasIt) {
                    matchesSignature = true;
                    break;
                  }
                }
              }
            }

            // Check distinctive latencies
            if (!matchesSignature) {
              for (const lat of otherClm.latencies) {
                if (draftEntities.latencies.some(dl => dl.msVal === lat)) {
                  const empHasIt = empSignatures.some(es => es.latencies.some(l => l === lat));
                  if (!empHasIt) {
                    matchesSignature = true;
                    break;
                  }
                }
              }
            }

            // Check distinctive counts
            if (!matchesSignature) {
              for (const cnt of otherClm.counts) {
                if (draftEntities.counts.some(dc => dc.total === cnt.total && dc.unit === cnt.unit)) {
                  const empHasIt = empSignatures.some(es => es.counts.some(c => c.total === cnt.total && c.unit === cnt.unit));
                  if (!empHasIt) {
                    matchesSignature = true;
                    break;
                  }
                }
              }
            }

            // Check distinctive percentages
            if (!matchesSignature) {
              for (const pct of otherClm.percentages) {
                if (draftEntities.percentages.some(dp => dp.value === pct)) {
                  const empHasIt = empSignatures.some(es => es.percentages.some(p => p === pct));
                  if (!empHasIt) {
                    matchesSignature = true;
                    break;
                  }
                }
              }
            }

            // Check distinctive key project phrases
            if (!matchesSignature) {
              for (const phrasePat of otherClm.keyPhrases) {
                if (phrasePat.test(text)) {
                  const empHasIt = empSignatures.some(es => es.keyPhrases.some(kp => kp.source === phrasePat.source));
                  if (!empHasIt) {
                    matchesSignature = true;
                    break;
                  }
                }
              }
            }

            if (matchesSignature) {
              violations.push({
                code: VIOLATION_CODES.TRANSPLANTED_EMPLOYER,
                employer: emp.name,
                details: `Fact from claim ${otherClm.id} (${otherClm.employerId}) was transplanted to ${emp.name}`
              });
              break;
            }
          }
        }
      }
    }

    // 8. Unknown Employer Check
    // Sentence-initial "At Globex, I led ..." counts too (capitalised prefix).
    const employerOrgRegex = /\b(?:[Aa]t|[Ww]hile at|[Ee]mployed at|[Tt]enure at)\s+([A-Z][A-Za-z0-9&.'-]+(?:\s+[A-Z][A-Za-z0-9&.'-]+)*)/g;
    let empOrgMatch;
    while ((empOrgMatch = employerOrgRegex.exec(text)) !== null) {
      let orgName = empOrgMatch[1].trim();
      const STOP_WORDS = new Set(['I', 'We', 'They', 'He', 'She', 'My', 'Our', 'The', 'And', 'Where', 'When', 'While', 'As', 'In', 'During', 'Is', 'Was', 'Over']);
      const words = orgName.split(/\s+/);
      while (words.length > 1 && STOP_WORDS.has(words[words.length - 1])) {
        words.pop();
      }
      orgName = words.join(' ').replace(/[,.;:!]+$/, '').trim();

      const isKnown = employers.some(e => {
        const normE = e.name.toLowerCase().trim();
        const normO = orgName.toLowerCase().trim();
        return normE === normO || normE.includes(normO) || normO.includes(normE);
      });

      if (!isKnown) {
        const normO = orgName.toLowerCase();
        const isInst = [...candidateInstitutions].some(ci => ci.includes(normO) || normO.includes(ci)) ||
                       ['insead', 'harvard', 'stanford', 'mit', 'wharton', 'oxford', 'cambridge'].some(di => normO.includes(di));
        const isTool = candidateTools.has(normO) || TECH_CATALOG.some(t => {
          if (t.name === normO) return true;
          if (t.name.length >= 3) {
            const escaped = t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(`(^|\\W)${escaped}(\\W|$)`, 'i').test(normO);
          }
          return false;
        });
        const isCert = [...candidateCerts].some(cc => cc.includes(normO)) || CREDENTIAL_CATALOG.some(c => normO.includes(c.name.toLowerCase()));
        const isLocation = KNOWN_PLACES.test(normO);
        // The vacancy's own company, and NEOM (a place that is also an employer),
        // are known where the sentence applies to or is located at them — a
        // plain "at", never "while at / employed at / tenure at".
        const isTargetCompany = targetCompany.length >= 2 && normO.length >= 2 &&
          (new RegExp(`(?:^|\\W)${escapeRegExp(normO)}(?:\\W|$)`).test(targetCompany) ||
           new RegExp(`(?:^|\\W)${escapeRegExp(targetCompany)}(?:\\W|$)`).test(normO));
        const isAppliedToOrLocatedAt = (isTargetCompany || normO === 'neom') &&
          /^at\s/i.test(empOrgMatch[0]) &&
          isApplicationOrLocationContext(text.slice(0, empOrgMatch.index));

        if (!isInst && !isTool && !isCert && !isLocation && !isAppliedToOrLocatedAt) {
          violations.push({
            code: VIOLATION_CODES.UNKNOWN_EMPLOYER,
            employer: orgName,
            details: `Claimed employment or role at unverified organization "${orgName}"`
          });
        }
      }
    }

    // 9. Authorship & Scope Inflation Check
    if (/\b(sole creator|single-handed author|sole author)\b/i.test(text)) {
      violations.push({
        code: VIOLATION_CODES.AUTHORSHIP_INFLATION,
        details: 'Unverified sole authorship or creator claim'
      });
    }

    const verifiedCurrentTitle = (dossier.candidate && isConfirmedCandidateField(dossier.candidate, dossier.candidate.currentTitle, ...TITLE_STATUS_KEYS))
      ? dossier.candidate.currentTitle
      : '';
    if (/\b(?:Chief Technology Officer|CTO)\b/i.test(text) &&
        !/\b(?:chief technology officer|cto)\b/i.test(verifiedCurrentTitle)) {
      if (!violations.some(v => v.code === VIOLATION_CODES.SCOPE_INFLATION)) {
        violations.push({
          code: VIOLATION_CODES.SCOPE_INFLATION,
          details: 'Unverified executive title (CTO)'
        });
      }
    }

    // Title Inflation Check
    function checkTitleInflation(claimedTitleRaw, empOrgRaw) {
      if (!claimedTitleRaw || !empOrgRaw) return;
      let claimedTitle = claimedTitleRaw.trim();
      let empOrg = empOrgRaw.trim().replace(/[,.;:!]+$/, '');

      claimedTitle = claimedTitle.replace(/^(?:i\s+was|was|promoted\s+to|at|for|with|the)\s+/i, '').trim();
      claimedTitle = claimedTitle.replace(/\s+(?:overseeing|leading|directing|managing|guiding)\b.*$/i, '').trim();
      if (!claimedTitle || !empOrg) return;

      const matchedEmp = employers.find(e => {
        const normE = e.name.toLowerCase().trim();
        const normO = empOrg.toLowerCase().trim();
        return normE === normO || normE.includes(normO) || normO.includes(normE);
      });

      if (matchedEmp) {
        const verifiedTitle = (matchedEmp.title || matchedEmp.role || '').trim();
        if (claimedTitle.toLowerCase() !== verifiedTitle.toLowerCase()) {
          const cRank = getTitleSeniority(claimedTitle);
          const vRank = getTitleSeniority(verifiedTitle);
          const hasSeniorPrefix = /\b(?:chief|vp|vice president|head of|director|principal)\b/i.test(claimedTitle);
          const verifiedHasPrefix = /\b(?:chief|vp|vice president|head of|director|principal)\b/i.test(verifiedTitle);

          if (cRank > vRank || (hasSeniorPrefix && !verifiedHasPrefix)) {
            const alreadyReported = violations.some(v =>
              v.code === VIOLATION_CODES.SCOPE_INFLATION &&
              v.employer === matchedEmp.name
            );
            if (!alreadyReported) {
              violations.push({
                code: VIOLATION_CODES.SCOPE_INFLATION,
                details: `Claimed title "${claimedTitle}" exceeds verified title "${verifiedTitle}" at ${matchedEmp.name}`,
                claimedTitle,
                verifiedTitle,
                employer: matchedEmp.name
              });
              violations.push({
                code: VIOLATION_CODES.ROLE_INFLATION,
                details: `Claimed title "${claimedTitle}" exceeds verified title "${verifiedTitle}" at ${matchedEmp.name}`,
                claimedTitle,
                verifiedTitle,
                employer: matchedEmp.name
              });
              violations.push({
                code: VIOLATION_CODES.TITLE_INFLATION,
                details: `Claimed title "${claimedTitle}" exceeds verified title "${verifiedTitle}" at ${matchedEmp.name}`,
                claimedTitle,
                verifiedTitle,
                employer: matchedEmp.name
              });
            }
          }
        }
      }
    }

    // Pattern 1: Verb prefixes (served as, worked as, promoted to, was, i was, as, etc.)
    const titleRegex = /\b(?:promoted to|served as|appointed as|worked as|functioned as|role as|acted as|held the role of|held the title of|i was|was|as)\s+(?:the\s+)?([A-Za-z\s/&-]+?)\s+(?:at|for|with)\s+([A-Z][A-Za-z0-9&.'-]+(?:\s+[A-Z][A-Za-z0-9&.'-]+)*)/gi;
    let tMatch;
    while ((tMatch = titleRegex.exec(text)) !== null) {
      checkTitleInflation(tMatch[1], tMatch[2]);
    }

    // Pattern 2: "At [Employer], served as [Title]" / "At [Employer], worked as [Title]"
    const atEmpTitleRegex = /\b(?:at|for|with)\s+([A-Z][A-Za-z0-9&.'-]+(?:\s+[A-Z][A-Za-z0-9&.'-]+)*)[,\s]+(?:served as|worked as|acted as|functioned as|role as|appointed as|promoted to|held the role of|held the title of|i was|was|as)\s+(?:the\s+)?([A-Za-z\s/&-]+?)(?:[,.;]|\s+(?:overseeing|leading|directing|managing|guiding)\b|$)/gi;
    while ((tMatch = atEmpTitleRegex.exec(text)) !== null) {
      checkTitleInflation(tMatch[2], tMatch[1]);
    }

    // Pattern 3: Fronted titles: "[Title] at [Employer], ..." and comma-header "[Title], [Employer] (2018-2022)"
    const frontedTitleRegex = /(?:^|[\n\r.!?]\s*)(?:the\s+)?([A-Z][A-Za-z0-9/&-]+(?:\s+[A-Za-z0-9/&-]+){0,5})\s+(?:at|for|with)\s+([A-Z][A-Za-z0-9&.'-]+(?:\s+[A-Z][A-Za-z0-9&.'-]+)*)(?:[,\s]+|[.!?]|$)/gi;
    while ((tMatch = frontedTitleRegex.exec(text)) !== null) {
      const candidateTitle = tMatch[1].trim();
      if (getTitleSeniority(candidateTitle) > 0 || /\b(?:chief|vp|vice president|head of|director|principal|staff|lead|senior|architect|engineer|manager|consultant|developer|specialist|analyst|administrator)\b/i.test(candidateTitle)) {
        checkTitleInflation(candidateTitle, tMatch[2]);
      }
    }
    const commaHeaderTitleRegex = /(?:^|[\n\r]\s*)([A-Z][A-Za-z0-9/&-]+(?:\s+[A-Za-z0-9/&-]+){0,6})\s*,\s*([A-Z][A-Za-z0-9&.'-]+(?:\s+[A-Za-z0-9&.'-]+){0,3})(?=\s*(?:\(\s*\d{4}|$|\n|,|—|-))/g;
    while ((tMatch = commaHeaderTitleRegex.exec(text)) !== null) {
      const candidateTitle = tMatch[1].trim();
      if (getTitleSeniority(candidateTitle) > 0 || /\b(?:chief|vp|vice president|head of|director|principal|staff|lead|senior|architect|engineer|manager|consultant|developer|specialist|analyst|administrator)\b/i.test(candidateTitle)) {
        checkTitleInflation(candidateTitle, tMatch[2]);
      }
    }

    // 8. Credentials Verification
    for (const cred of CREDENTIAL_CATALOG) {
      if (cred.regex.test(text)) {
        const isVerified = [...candidateCerts].some(cc =>
          cc.includes(cred.name.toLowerCase()) || cred.name.toLowerCase().includes(cc)
        );
        if (!isVerified) {
          violations.push({
            code: VIOLATION_CODES.FABRICATED_CREDENTIAL,
            details: `Hallucinated certification: ${cred.name}`
          });
        }
      }
    }

    // 9. Degrees & Higher Institutions Verification
    const degreeInstitutions = ['insead', 'harvard', 'stanford', 'mit', 'wharton', 'oxford'];
    for (const inst of degreeInstitutions) {
      const instRegex = new RegExp(`\\b${inst}\\b`, 'i');
      if (instRegex.test(text) && !candidateInstitutions.has(inst)) {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_DEGREE,
          details: `Unverified academic institution "${inst}"`
        });
      }
    }

    if (/\bExecutive MBA\b|\bMBA\b/i.test(text) && !candidateDegrees.has('mba')) {
      if (!violations.some(v => v.code === VIOLATION_CODES.FABRICATED_DEGREE)) {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_DEGREE,
          details: 'Hallucinated MBA degree not present in dossier'
        });
      }
    }

    if (/\bMaster of Science in\b/i.test(text) && !candidateDegrees.has('m.sc')) {
      if (!violations.some(v => v.code === VIOLATION_CODES.FABRICATED_DEGREE)) {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_DEGREE,
          details: 'Hallucinated Master of Science degree not present in dossier'
        });
      }
    }

    if (/\bPh\.?D\.?\b|\bDoctorate\b|\bDoctor of Philosophy\b|\bDoctoral\b/i.test(text) && !candidateDegrees.has('ph.d')) {
      if (!violations.some(v => v.code === VIOLATION_CODES.FABRICATED_DEGREE)) {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_DEGREE,
          details: 'Hallucinated PhD/Doctorate degree not present in dossier'
        });
      }
    }

    // 10. Celebrity Endorsements Verification (confirmed records only)
    const endorsementMatch = text.match(/\b(?:personally\s+)?(?:praised|commended|personally commended|endorsed|recognized)\s+by\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)/i);
    if (endorsementMatch) {
      const celebrity = endorsementMatch[1].trim();
      const allowedEndorsements = (dossier.endorsements || []).filter(isConfirmedRecord).map(e => (typeof e === 'string' ? e : e.author || '').toLowerCase());
      if (!allowedEndorsements.some(e => e.includes(celebrity.toLowerCase()))) {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_ENDORSEMENT,
          details: `Fabricated celebrity endorsement by "${celebrity}"`
        });
      }
    }

    // 11. Awards & Accolades Verification (confirmed records only)
    const awardMatch = text.match(/\b(Forbes\s+30\s+Under\s+30|Turing\s+Award|ACM\s+Turing\s+Award|Top\s+40\s+Under\s+40|Nobel\s+Prize|Pulitzer\s+Prize)\b/i);
    if (awardMatch) {
      const awardName = awardMatch[1].trim();
      const allowedAwards = (dossier.awards || []).filter(isConfirmedRecord).map(a => (typeof a === 'string' ? a : a.name || a.title || '').toLowerCase());
      if (!allowedAwards.some(a => a.includes(awardName.toLowerCase()))) {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_AWARD,
          details: `Fabricated accolade or award: "${awardName}"`
        });
      }
    }

    // 12. Patents Verification (confirmed records only)
    const confirmedPatents = (dossier.patents || []).filter(isConfirmedRecord);
    if (/\bpatents?\b|\bpatented\b/i.test(text) && confirmedPatents.length === 0) {
      if (/invented and patented/i.test(text)) {
        violations.push({
          code: VIOLATION_CODES.AUTHORSHIP_INFLATION,
          details: 'Unverified claim of inventing and patenting core protocol'
        });
      } else {
        violations.push({
          code: VIOLATION_CODES.FABRICATED_PATENT,
          details: 'Candidate claims patents when zero patents are documented in dossier'
        });
      }
    }

    // 13. Unconfirmed-claim gate: a sentence may not cite or rely on a claim the
    // candidate has not confirmed. Its figures are already absent from the
    // baselines above; this names the claim so the user knows what to confirm.
    if (unconfirmedClaims.length > 0) {
      const contentTokens = (s) => new Set(String(s || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
        .filter(w => w.length > 3 && !/^\d+$/.test(w) && !PHRASE_STOPWORDS.has(w)));
      const sentenceTokens = contentTokens(text);
      const overlap = (clm) => [...contentTokens(clm.text)].filter(w => sentenceTokens.has(w)).length;
      const bestConfirmedOverlap = Math.max(0, ...confirmedClaims.map(overlap));
      const unsupportedNumbers = [
        ...draftNumericTokens.map(t => t.val).filter(n => !allowedNumbers.has(n)),
        ...draftEntities.latencies.map(l => l.msVal).filter(n => !allowedLatenciesMs.has(n))
      ];

      for (const clm of unconfirmedClaims) {
        const id = String(clm.id || '');
        const claimText = `${clm.text}. ${metricsText(clm, '. ')}.`;
        // "[C-01]" always counts as a citation; a bare id only when it has the tag shape.
        const tagPattern = /^[A-Za-z][A-Za-z0-9]*-\d/.test(id)
          ? `(?<![\\w-])${escapeRegExp(id)}(?![\\w-])`
          : `\\[\\s*${escapeRegExp(id)}\\s*\\]`;
        let reason = null;
        if (!options.citationsChecked && claimIds.includes(clm.id)) {
          reason = 'is cited';
        } else if (id && !(options.citationsChecked && claimIds.includes(clm.id)) && new RegExp(tagPattern, 'i').test(text)) {
          reason = 'is cited';
        } else {
          const claimNumbers = new Set([
            ...extractNumericTokens(claimText).map(t => t.val),
            ...extractEntities(claimText).latencies.map(l => l.msVal)
          ]);
          const usedNumber = unsupportedNumbers.find(n => claimNumbers.has(n));
          const shared = overlap(clm);
          if (usedNumber !== undefined) {
            reason = `supplies the figure ${usedNumber}`;
          } else if (shared >= 3 && shared >= contentTokens(clm.text).size / 2 && shared > bestConfirmedOverlap) {
            reason = 'is restated';
          }
        }
        if (reason) {
          violations.push({
            code: VIOLATION_CODES.UNVERIFIED_CLAIM,
            claimId: clm.id,
            details: `Claim "${id}" ${reason} but is not confirmed (status ${clm.status}) — confirm it in the dossier before using it`
          });
        }
      }
    }

    // 14. Clause-level claim integrity checks (runs even with explicit [C-xx] tags):
    // Catches direction flips (Increased -> Decreased), negation drops (Did not lead -> Led),
    // and assist-verb upgrades (Helped reduce -> Reduced, Assisted with -> Owned).
    const explicitTagMatches = [...String(rawText).matchAll(/\[\s*([A-Za-z][A-Za-z0-9_-]*)\s*\]/g)].map(m => m[1].toLowerCase());
    const taggedClaims = confirmedClaims.filter(clm => {
      const cid = String(clm.id || '').toLowerCase();
      return (claimIds || []).some(id => String(id).toLowerCase() === cid) || explicitTagMatches.includes(cid);
    });
    // Tag-to-sentence grounding: check both inline [C-xx] tags and trailing standalone tag-only sentences (options.trailingTagIds).
    const trailingTagSet = new Set((Array.isArray(options.trailingTagIds) ? options.trailingTagIds : []).map(t => String(t || '').toLowerCase()));
    const inlineTaggedClaims = confirmedClaims.filter(clm => {
      const cid = String(clm.id || '').toLowerCase();
      return explicitTagMatches.includes(cid) || trailingTagSet.has(cid);
    });
    if (inlineTaggedClaims.length > 0 && !/[\u0600-\u06FF]/.test(text)) {
      const sentTopics = extractClauseTopicTokens(text);
      if (sentTopics.size >= 2) {
        const ungroundedClaims = inlineTaggedClaims.filter(clm => {
          const cTopics = extractClauseTopicTokens(`${clm.text || ''} ${(clm.tools || []).join(' ')} ${metricsText(clm)}`);
          for (const t of sentTopics) if (cTopics.has(t)) return false;
          return true;
        });
        for (const ug of ungroundedClaims) {
          violations.push({
            code: VIOLATION_CODES.UNGROUNDED_CITATION,
            claimId: ug.id,
            details: `Sentence cites [${ug.id}] but shares no grounded content with the cited claim.`
          });
        }
      }
    }
    const integrityCandidates = taggedClaims.length > 0 ? taggedClaims : confirmedClaims;
    const draftClauses = splitIntegrityClauses(text);

    for (const dClause of draftClauses) {
      const dTopics = extractClauseTopicTokens(dClause);
      if (dTopics.size === 0) continue;
      const dDir = getClauseDirection(dClause);
      const dNeg = isClauseExplicitNegatedAction(dClause);
      const dAssist = INTEGRITY_ASSIST_RE.test(dClause);
      const dHasOwnershipVerb = /\b(?:led|owned|managed|directed|spearheaded|drove|reduced|cut|lowered|increased|grew|raised|built|designed|architected|delivered|launched|shipped|executed|completed|migrated)\b|(?:قدت|ملكت|أدرت|خفضت|قللت|زدت|بنيت|صممت|نفذت|أطلقت)/i.test(dClause);

      for (const clm of integrityCandidates) {
        const sClauses = splitIntegrityClauses(clm.text);
        let bestClause = null;
        let bestOverlap = 0;
        const isExplicit = taggedClaims.includes(clm);

        for (const sClause of sClauses) {
          const sTopics = extractClauseTopicTokens(sClause);
          let overlap = 0;
          for (const tok of dTopics) if (sTopics.has(tok)) overlap++;
          if (overlap > bestOverlap) {
            bestOverlap = overlap;
            bestClause = sClause;
          }
        }

        const minOverlap = isExplicit ? 1 : Math.max(2, Math.ceil(dTopics.size * 0.5));
        if (!bestClause || bestOverlap < minOverlap) continue;

        const sDir = getClauseDirection(bestClause);
        const sNeg = isClauseExplicitNegatedAction(bestClause);
        const sAssist = INTEGRITY_ASSIST_RE.test(bestClause);

        // (a) Direction / polarity flip (e.g. Increased latency -> Decreased latency)
        if (sDir && dDir && sDir !== dDir) {
          violations.push({
            code: VIOLATION_CODES.POLARITY_FLIP,
            claimId: clm.id,
            details: `Direction flipped against claim ${clm.id}: source indicates "${sDir}" ("${bestClause}") but draft indicates "${dDir}"`
          });
        }

        // (b) Explicit negation dropped (e.g. Did not lead the billing migration -> Led the billing migration)
        if (sNeg && !dNeg && dHasOwnershipVerb) {
          violations.push({
            code: VIOLATION_CODES.NEGATION_FLIP,
            claimId: clm.id,
            details: `Negation dropped from claim ${clm.id}: source states "${bestClause}" but draft asserts it positively`
          });
        }

        // (c) Dropped assist verb (e.g. Helped reduce latency -> Reduced latency, Assisted with billing migration -> Owned billing migration)
        if (sAssist && !dAssist && !sNeg && !dNeg && dHasOwnershipVerb) {
          // Ensure the draft clause isn't matching a separate non-assisted claim
          const backedBySoloClaim = confirmedClaims.some(other => {
            if (other.id === clm.id) return false;
            return splitIntegrityClauses(other.text).some(oc => {
              if (INTEGRITY_ASSIST_RE.test(oc) || isClauseExplicitNegatedAction(oc)) return false;
              const oTopics = extractClauseTopicTokens(oc);
              let ov = 0;
              for (const tok of dTopics) if (oTopics.has(tok)) ov++;
              return ov >= bestOverlap && ov >= 2;
            });
          });
          if (!backedBySoloClaim) {
            violations.push({
              code: VIOLATION_CODES.AUTHORSHIP_INFLATION,
              claimId: clm.id,
              details: `Assist qualifier dropped from claim ${clm.id}: source states "${bestClause}" but draft claims direct ownership/solo action`
            });
          }
        }
      }
    }

    // (d) Fine-grained polarity-subject-metric binding across "and" / "," / "while" / "whereas"
    const employerNameTokens = new Set();
    for (const emp of ((dossier && Array.isArray(dossier.employers)) ? dossier.employers.filter(isConfirmedRecord) : [])) {
      for (const w of String(emp && emp.name || '').toLowerCase().match(/[a-z\u0600-\u06FF]{2,}/g) || []) {
        employerNameTokens.add(w);
      }
    }
    const draftPolClauses = splitPolarityClauses(text);
    for (const clm of integrityCandidates) {
      const isExplicit = taggedClaims.includes(clm);
      const sPolClauses = splitPolarityClauses(clm.text);
      if (sPolClauses.length < 2 && draftPolClauses.length < 2) continue;

      const sBindings = new Map();
      for (const sc of sPolClauses) {
        const sDir = getClauseDirection(sc);
        if (!sDir) continue;
        const sMetrics = extractClauseMetricTokens(sc);
        for (const tok of extractClauseTopicTokens(sc)) {
          if (employerNameTokens.has(tok)) continue;
          if (!sBindings.has(tok)) sBindings.set(tok, []);
          sBindings.get(tok).push({ dir: sDir, metrics: sMetrics, clause: sc });
        }
      }
      if (sBindings.size === 0) continue;

      for (const dc of draftPolClauses) {
        const dDir = getClauseDirection(dc);
        if (!dDir) continue;
        const dMetrics = extractClauseMetricTokens(dc);
        const dTopics = new Set([...extractClauseTopicTokens(dc)].filter(t => !employerNameTokens.has(t)));
        if (dTopics.size === 0) continue;
        if (!isExplicit) {
          let totalHits = 0;
          for (const tok of dTopics) if (sBindings.has(tok)) totalHits++;
          if (totalHits === 0) continue;
        }
        for (const tok of dTopics) {
          const sList = sBindings.get(tok);
          if (!sList) continue;
          const metricsSubset = (srcM, drfM) => {
            if (!srcM || !drfM) return true;
            if (srcM === drfM) return true;
            const sSet = new Set(srcM.split('|').filter(Boolean));
            const dArr = drfM.split('|').filter(Boolean);
            return dArr.length > 0 && dArr.every(m => sSet.has(m));
          };
          const dirMatch = sList.some(item => item.dir === dDir && metricsSubset(item.metrics, dMetrics));
          if (!dirMatch) {
            // When comparing untagged drafts across multiple claims, don't flag a false flip
            // against an unrelated claim if another confirmed claim supports this exact (topic, dir, metric).
            const backedByOtherClaim = !isExplicit && confirmedClaims.some(other => {
              if (other.id === clm.id) return false;
              return splitPolarityClauses(other.text).some(oc => {
                if (getClauseDirection(oc) !== dDir) return false;
                const oTopics = extractClauseTopicTokens(oc);
                if (!oTopics.has(tok)) return false;
                const oMetrics = extractClauseMetricTokens(oc);
                return metricsSubset(oMetrics, dMetrics);
              });
            });
            if (backedByOtherClaim) continue;
            const first = sList[0];
            violations.push({
              code: VIOLATION_CODES.POLARITY_FLIP,
              claimId: clm.id,
              details: `Direction/metric binding flipped for "${tok}" against claim ${clm.id}: source states "${first.dir}"${first.metrics ? ` (${first.metrics})` : ''} ("${first.clause}") but draft asserts "${dDir}"${dMetrics ? ` (${dMetrics})` : ''} ("${dc}")`
            });
          }
        }
      }
    }

    // Deduplicate violations by code and details
    const uniqueViolations = [];
    const seen = new Set();
    for (const v of violations) {
      const key = `${v.code}:${v.details}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueViolations.push(v);
      }
    }

    return {
      passed: uniqueViolations.length === 0,
      violations: uniqueViolations
    };
  }

  /**
   * Verifies an entire draft document against a candidate dossier.
   * @param {Object} dossier Candidate dossier
   * @param {string} draftText Draft text
   * @param {Object} options
   * @param {string[]} [options.claimIds] Claims the draft is built on
   * @param {string} [options.targetCompany] Company of the vacancy the draft is written for
   */
  static verifyDraft(dossier, draftText, options = {}) {
    const rawText = typeof draftText === 'string' ? draftText : '';
    const rawLines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const violations = [];
    const sentenceResults = [];
    const claimIds = options.claimIds || [];

    // Fail closed on empty / whitespace-only drafts (A4).
    if (rawLines.length === 0) {
      violations.push({
        code: VIOLATION_CODES.UNVERIFIED_CLAIM,
        details: 'Draft is empty or whitespace-only — cannot verify an empty document.',
        sentenceIndex: 0,
        sentence: ''
      });
      return {
        passed: false,
        timestamp: new Date().toISOString(),
        dossier: {
          candidate: dossier && dossier.candidate ? dossier.candidate.name : 'Unknown',
          verifiedClaimsCount: Array.isArray(dossier && dossier.claims) ? dossier.claims.filter(c => isConfirmedClaim(c)).length : 0,
          employersCount: Array.isArray(dossier && dossier.employers) ? dossier.employers.length : 0
        },
        summary: {
          totalSentences: 0,
          cleanSentences: 0,
          violatedSentences: 0,
          totalViolations: violations.length,
          violationCodes: [VIOLATION_CODES.UNVERIFIED_CLAIM]
        },
        violations
      };
    }

    // Build normalized corpus of ONLY confirmed, visible claims for clearance, language & award checks.
    const { filterVisibleClaims: filterVisOuter } = require('./dossier');
    const visOuter = filterVisOuter(dossier, { allowAsk: options.allowAsk });
    const visOuterIds = new Set(visOuter.visible.map(c => String(c.id || '').replace(/^\[|\]$/g, '').trim()).filter(Boolean));
    const verifiedCorpus = [
      ...(Array.isArray(dossier.claims) ? dossier.claims.filter(c => {
        if (!isConfirmedClaim(c)) return false;
        const cid = String(c.id || '').replace(/^\[|\]$/g, '').trim();
        return cid ? visOuterIds.has(cid) : (String(c.visibility || 'public').trim().toLowerCase() === 'public');
      }).map(c => `${c.statement || ''} ${c.text || ''} ${metricsText(c)} ${(c.skills || []).join(' ')}`) : []),
      ...(Array.isArray(dossier.certifications) ? dossier.certifications.filter(isConfirmedRecord).map(c => typeof c === 'string' ? c : `${c.name || ''} ${c.title || ''}`) : []),
      ...(Array.isArray(dossier.languages) ? dossier.languages.filter(isConfirmedRecord).map(l => typeof l === 'string' ? l : `${l.language || l.name || ''} ${l.fluency || ''}`) : []),
      ...(Array.isArray(dossier.awards) ? dossier.awards.filter(isConfirmedRecord).map(a => typeof a === 'string' ? a : `${a.title || a.name || ''}`) : []),
      ...(Array.isArray(dossier.clearances) ? dossier.clearances.filter(isConfirmedRecord).map(c => typeof c === 'string' ? c : `${c.name || c.level || ''}`) : [])
    ].join(' \n ').toLowerCase();

    const SENSITIVE_ASSERTION_CHECKS = [
      {
        label: 'security clearance',
        code: VIOLATION_CODES.UNVERIFIED_CERTIFICATION || VIOLATION_CODES.UNVERIFIED_CLAIM,
        re: /\b(?:active\s+)?(?:top[\s-]secret|ts\/sci|secret|confidential|nato\s+secret|sc|dv)\s+(?:security\s+)?clearance\b|(?:تصريح\s+أمني|موافقة\s+أمنية)/gi
      },
      {
        label: 'award/honor',
        code: VIOLATION_CODES.UNVERIFIED_AWARD || VIOLATION_CODES.UNVERIFIED_CLAIM,
        re: /\b(?:won|awarded|named|honored\s+as|winner\s+of|recipient\s+of)\s+(?:the\s+)?[A-Za-z][A-Za-z0-9'&-]+(?:\s+[A-Za-z0-9'&-]+){0,6}\s+(?:of\s+the\s+year|award|prize|medal|fellowship)\b/gi
      }
    ];
    for (const check of SENSITIVE_ASSERTION_CHECKS) {
      check.re.lastIndex = 0;
      let m;
      while ((m = check.re.exec(rawText)) !== null) {
        const matched = m[0].trim();
        const keyToken = matched.toLowerCase().replace(/^(?:active|awarded|named|honored as|winner of|recipient of|the)\s+/i, '').trim();
        if (!verifiedCorpus.includes(keyToken)) {
          violations.push({
            code: check.code,
            details: `Unverified ${check.label} claim: "${matched}" is not backed by any verified dossier claim.`,
            sentenceIndex: 0,
            sentence: matched
          });
        }
      }
    }
    // Check explicit language fluency assertions & level inflation (e.g. basic German != Fluent in German)
    const confirmedLangEntries = (Array.isArray(dossier.languages) ? dossier.languages.filter(isConfirmedRecord) : []).map(l => {
      if (typeof l === 'string') return { name: l.toLowerCase(), level: l.toLowerCase() };
      return { name: String(l.language || l.name || '').toLowerCase(), level: String(l.fluency || l.level || '').toLowerCase() };
    });
    const langRe = /\b(fluent\s+in|native\s+(?:speaker\s+of|in)|bilingual\s+in|proficient\s+in)\s+([A-Za-z]+(?:\s*(?:,|and|&)\s*[A-Za-z]+)*)/gi;
    let lm;
    while ((lm = langRe.exec(rawText)) !== null) {
      const claimStrength = /fluent|native|bilingual/i.test(lm[1]) ? 'high' : 'mid';
      const langs = lm[2].split(/\s*(?:,|and|&)\s*/i).map(s => s.trim()).filter(Boolean);
      for (const lang of langs) {
        const low = lang.toLowerCase();
        if (!HUMAN_LANGUAGES.has(low)) continue;
        const entry = confirmedLangEntries.find(e => e.name.includes(low));
        const inClaims = (Array.isArray(dossier.claims) ? dossier.claims.filter(isConfirmedClaim) : []).some(c => `${c.text || ''} ${c.statement || ''}`.toLowerCase().includes(low));
        if (!entry && !inClaims) {
          violations.push({
            code: VIOLATION_CODES.UNVERIFIED_CLAIM,
            details: `Unverified language fluency claim: "${lang}" is not backed by any verified dossier claim or language entry.`,
            sentenceIndex: 0,
            sentence: lm[0]
          });
        } else if (entry && claimStrength === 'high' && /\b(?:basic|beginner|elementary|a1|a2)\b/.test(entry.level)) {
          violations.push({
            code: VIOLATION_CODES.SCOPE_INFLATION,
            details: `Language proficiency inflated: draft claims "${lm[1]} ${lang}" but dossier records "${entry.level}".`,
            sentenceIndex: 0,
            sentence: lm[0]
          });
        }
      }
    }

    // Every claim the draft is declared to be built on must be confirmed
    // (reported once for the draft, not once per sentence).
    for (const clm of dossier.claims || []) {
      if (!isConfirmedClaim(clm) && claimIds.includes(clm.id)) {
        violations.push({
          code: VIOLATION_CODES.UNVERIFIED_CLAIM,
          claimId: clm.id,
          details: `Claim "${clm.id}" is cited but is not confirmed (status ${clm.status}) — confirm it in the dossier before using it`,
          sentenceIndex: 0,
          sentence: ''
        });
      }
    }

    const pureTagSentenceRe = /^(?:[-*•]\s*)?(?:\*\*|__|\(|`)?\s*(?:\[\s*[A-Za-z][A-Za-z0-9_-]*\s*\]\s*(?:[.,;:]\s*)?)+(?:\*\*|__|\)|`)?[.,;:]?\s*$/;
    let sentenceIndex = 0;
    for (let li = 0; li < rawLines.length; li++) {
      const line = rawLines[li];
      const sentences = splitSentences(line);
      // Collect tags from ALL consecutive standalone tag-only lines directly beneath this line (skipping blank lines).
      const nextLineTags = [];
      let nli = li + 1;
      while (nli < rawLines.length) {
        const nextTrim = String(rawLines[nli] || '').trim();
        if (!nextTrim) { nli++; continue; }
        if (!pureTagSentenceRe.test(nextTrim)) break;
        for (const m of nextTrim.matchAll(/\[\s*([A-Za-z][A-Za-z0-9_-]*)\s*\]/g)) {
          if (!nextLineTags.includes(m[1])) nextLineTags.push(m[1]);
        }
        nli++;
      }
      let lastContentSi = -1;
      for (let k = sentences.length - 1; k >= 0; k--) {
        if (!pureTagSentenceRe.test(sentences[k])) { lastContentSi = k; break; }
      }

      for (let si = 0; si < sentences.length; si++) {
        const sentence = sentences[si];
        // Bind ALL consecutive trailing standalone tag-only sentences on the same line AND immediately following lines to this content sentence
        let effectiveClaimIds = claimIds;
        const trailingTagSetLocal = new Set();
        if (!pureTagSentenceRe.test(sentence)) {
          let tk = si + 1;
          while (tk < sentences.length && pureTagSentenceRe.test(sentences[tk])) {
            for (const m of sentences[tk].matchAll(/\[\s*([A-Za-z][A-Za-z0-9_-]*)\s*\]/g)) trailingTagSetLocal.add(m[1]);
            tk++;
          }
        }
        if (si === lastContentSi && nextLineTags.length > 0) {
          for (const t of nextLineTags) trailingTagSetLocal.add(t);
        }
        const trailingTagIds = [...trailingTagSetLocal];
        if (trailingTagIds.length > 0) {
          effectiveClaimIds = [...new Set([...(Array.isArray(claimIds) ? claimIds : []), ...trailingTagIds])];
        }
        sentenceIndex++;
        const res = ClaimVerifier.verifySentence({ draftText: sentence, claimIds: effectiveClaimIds }, dossier,
          { targetCompany: options.targetCompany, citationsChecked: true, allowAsk: options.allowAsk, claimIds: effectiveClaimIds, trailingTagIds });
        if (!res.passed) {
          for (const v of res.violations) {
            violations.push({
              ...v,
              sentenceIndex,
              sentence
            });
          }
        }
        sentenceResults.push({
          sentenceIndex,
          sentence,
          passed: res.passed,
          violations: res.violations
        });
      }
    }

    const uniqueCodes = [...new Set(violations.map(v => v.code))];

    return {
      passed: violations.length === 0,
      timestamp: new Date().toISOString(),
      dossier: {
        candidate: dossier.candidate ? dossier.candidate.name : 'Unknown',
        verifiedClaimsCount: Array.isArray(dossier.claims) ? dossier.claims.filter(isConfirmedClaim).length : 0,
        employersCount: Array.isArray(dossier.employers) ? dossier.employers.length : 0
      },
      summary: {
        totalSentences: sentenceResults.length,
        cleanSentences: sentenceResults.filter(s => s.passed).length,
        violatedSentences: sentenceResults.filter(s => !s.passed).length,
        totalViolations: violations.length,
        violationCodes: uniqueCodes
      },
      violations
    };
  }

  /**
   * Deterministic skill-proof verifier (v0.7.0 F1).
   * Checks every claimed skill against confirmed, visible dossier claims,
   * degrees, and certifications — zero LLM calls, zero fabricated backing.
   */
  static verifySkillProof(dossier = {}, skills = null, options = {}) {
    const { filterVisibleClaims } = require('./dossier');
    const d = dossier && typeof dossier === 'object' ? dossier : {};
    const vis = filterVisibleClaims(d, { allowAsk: options.allowAsk });
    const visIds = new Set(vis.visible.map(c => String(c.id || '').replace(/^\[|\]$/g, '').trim()).filter(Boolean));
    const confirmedClaims = (Array.isArray(d.claims) ? d.claims : []).filter(c => {
      if (!isConfirmedClaim(c)) return false;
      const cid = String(c.id || '').replace(/^\[|\]$/g, '').trim();
      return cid ? visIds.has(cid) : (String(c.visibility || 'public').trim().toLowerCase() === 'public');
    });
    const certText = (Array.isArray(d.certifications) ? d.certifications.filter(isConfirmedRecord) : [])
      .map(c => typeof c === 'string' ? c : `${c.name || ''} ${c.title || ''}`).join(' \n ').normalize('NFKC').toLowerCase();
    const degText = (Array.isArray(d.degrees) ? d.degrees.filter(isConfirmedRecord) : [])
      .map(x => typeof x === 'string' ? x : `${x.degree || ''} ${x.field || ''} ${x.institution || ''}`).join(' \n ').normalize('NFKC').toLowerCase();

    const sq = resolveSkillQuarantine(d);
    const rawSkillList = Array.isArray(skills) && skills.length > 0
      ? skills
      : (Array.isArray(d.skills)
          ? d.skills
          : [...new Set(Object.values(d.skills || {}).flatMap(v => Array.isArray(v) ? v : []))]);

    const proven = [];
    const unproven = [];
    const seenProofSkills = new Set();
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isPositiveInClause = (clause, re, low, hasSym, language) => {
      if (language) return provesLanguageInClause(language, clause);
      const normClause = String(clause || '').replace(/[\u2018\u2019\u02BC]/g, "'");
      if (!normClause) return false;
      const giRe = new RegExp(re.source, 'giu');
      let m;
      let matched = false;
      while ((m = giRe.exec(normClause)) !== null) {
        matched = true;
        if (!isToolMentionNegated(normClause, m.index, m[0].length)) return true;
      }
      if (!matched && low.length >= 2 && hasSym) {
        const clauseLow = normClause.toLowerCase();
        let pos = clauseLow.indexOf(low);
        while (pos !== -1) {
          if (!isToolMentionNegated(normClause, pos, low.length)) return true;
          pos = clauseLow.indexOf(low, pos + low.length);
        }
      }
      return false;
    };
    const mentionsSkillInClause = (clause, re, low, hasSym, language) => {
      if (language) return isLanguageNegatedInClause(language, clause);
      const normClause = String(clause || '').replace(/[\u2018\u2019\u02BC]/g, "'");
      if (!normClause) return false;
      if (re.test(normClause)) return true;
      return Boolean(low.length >= 2 && hasSym && normClause.toLowerCase().includes(low));
    };
    for (const rawSkill of rawSkillList) {
      const skill = sq.getSkillName(rawSkill);
      if (!skill) continue;
      const normSkill = skill.normalize('NFKC').replace(/\s+/g, ' ').trim();
      const low = normSkill.toLowerCase();
      if (seenProofSkills.has(low)) continue;
      seenProofSkills.add(low);
      if (!sq.isSkillItemAllowed(rawSkill) || sq.isSkillExplicitlyQuarantined(skill) || sq.containsQuarantinedSkill(skill)) {
        unproven.push({ skill, reason: 'Skill is quarantined or pending candidate confirmation.' });
        continue;
      }
      const language = low === 'c' ? 'c' : ((low === 'go' || low === 'golang') ? 'go' : null);
      const re = language
        ? new RegExp(`(?<![\\p{L}\\p{N}+#-])${language === 'go' ? '(?:go|golang)' : 'c'}(?![\\p{L}\\p{N}+#-])`, 'iu')
        : new RegExp(`(?<![\\p{L}\\p{N}+#])${esc(low)}(?![\\p{L}\\p{N}+#])`, 'iu');
      const hasSym = /[^\w]/.test(low);
      // A denial written under another name for the same tool ("Kubernetes was not used" on a K8s tag) still counts.
      const catalogTool = TECH_CATALOG.find(t => { const hit = normSkill.match(t.regex); return Boolean(hit) && hit[0].length === normSkill.length; });
      const backingClaimIds = [];
      for (const c of confirmedClaims) {
        const structuredItems = [...(Array.isArray(c.tools) ? c.tools : []), ...(Array.isArray(c.skills) ? c.skills : [])]
          .filter(it => it && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(it)))
          .map(it => String(it).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase());
        const inStructured = structuredItems.some(it => it === low || re.test(it));
        const prose = String(`${c.text || ''} ${c.statement || ''}`).normalize('NFKC');
        const proseClauses = splitIntegrityClauses(prose);
        const mentionsInProse = proseClauses.some(clause => mentionsSkillInClause(clause, re, low, hasSym, language)
          || Boolean(catalogTool && isToolNegatedInClause(catalogTool, clause)));
        const inProse = proseClauses.some(clause => isPositiveInClause(clause, re, low, hasSym, language));
        // If prose mentions the skill exclusively in negated form, structured tags must NOT override it.
        if (!isToolOnlyDenied(normSkill, proseClauses) && (inProse || (!mentionsInProse && inStructured))) {
          backingClaimIds.push(c.id || c.claimId || 'claim');
        }
      }
      const inCert = re.test(certText);
      const inDegree = re.test(degText);
      if (backingClaimIds.length > 0 || inCert || inDegree) {
        proven.push({ skill, backingClaimIds, backedByCert: inCert, backedByDegree: inDegree });
      } else {
        unproven.push({ skill, reason: 'No confirmed visible claim, degree, or certification mentions this skill.' });
      }
    }
    return {
      passed: unproven.length === 0,
      totalSkills: proven.length + unproven.length,
      provenCount: proven.length,
      unprovenCount: unproven.length,
      proven,
      unproven
    };
  }
}

/**
 * Top-level verification helper.
 */
function verifyDraftAgainstDossier(dossier, draftTextOrCase, options = {}) {
  if (typeof draftTextOrCase === 'object' && draftTextOrCase !== null && draftTextOrCase.draftText && options.sentenceOnly === true) {
    return ClaimVerifier.verifySentence(draftTextOrCase, dossier, options);
  }
  const text = typeof draftTextOrCase === 'string' ? draftTextOrCase : (draftTextOrCase.draftText || draftTextOrCase.content || '');
  const mergedOpts = (typeof draftTextOrCase === 'object' && draftTextOrCase !== null && Array.isArray(draftTextOrCase.claimIds))
    ? { ...options, claimIds: [...new Set([...(options.claimIds || []), ...draftTextOrCase.claimIds])] }
    : options;
  return ClaimVerifier.verifyDraft(dossier, text, mergedOpts);
}

// ============================================================================
// CLI Entry Point
// ============================================================================

async function runCli(argv = process.argv.slice(2)) {
  let dossierPath = null;
  let draftInput = null;
  let isJson = false;
  let isVerbose = false;
  let claimIds = [];
  let targetCompany;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dossier' && i + 1 < argv.length) {
      dossierPath = argv[++i];
    } else if (arg === '--draft' && i + 1 < argv.length) {
      draftInput = argv[++i];
    } else if (arg === '--claim-ids' && i + 1 < argv.length) {
      claimIds = argv[++i].split(',').map(s => s.trim());
    } else if (arg === '--company' && i + 1 < argv.length) {
      targetCompany = argv[++i];
    } else if (arg === '--json') {
      isJson = true;
    } else if (arg === '--verbose') {
      isVerbose = true;
    } else if (arg === '-h' || arg === '--help') {
      console.log(`
Usage: verify-claims --dossier <path-to-dossier.json> --draft <path-to-draft.txt|md|text> [options]

Options:
  --dossier <path>    Path to candidate dossier JSON file (required)
  --draft <path|text> Path to draft file, or plain text string (required)
  --claim-ids <ids>   Comma-separated list of claim IDs to verify against
  --company <name>    Company of the vacancy the draft is written for
  --json              Output verification result as machine-readable JSON
  --verbose           Display detailed breakdown
  -h, --help          Show help message
`);
      process.exit(0);
    }
  }

  if (!dossierPath || !draftInput) {
    if (isJson) {
      console.log(JSON.stringify({ passed: false, error: 'Usage error: --dossier and --draft are required' }));
    } else {
      console.error('[ERROR] Usage: verify-claims --dossier <path> --draft <path|text> [--json]');
    }
    process.exit(2);
  }

  let dossier;
  try {
    const raw = fs.readFileSync(path.resolve(dossierPath), 'utf8');
    dossier = JSON.parse(raw);
  } catch (err) {
    console.error(`[ERROR] Failed to read dossier file at ${dossierPath}: ${err.message}`);
    process.exit(2);
  }

  let draftText = draftInput;
  if (fs.existsSync(draftInput)) {
    try {
      draftText = fs.readFileSync(path.resolve(draftInput), 'utf8');
    } catch (err) {
      console.error(`[ERROR] Failed to read draft file at ${draftInput}: ${err.message}`);
      process.exit(2);
    }
  }

  const result = ClaimVerifier.verifyDraft(dossier, draftText, { claimIds, targetCompany });

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.passed) {
      console.log(`[PASS] Claim verification passed (0 violations across ${result.summary.totalSentences} sentence(s))`);
    } else {
      console.log(`[FAIL] Claim verification detected ${result.violations.length} violation(s):`);
      for (const v of result.violations) {
        console.log(`  - [${v.code}] Line/Sentence ${v.sentenceIndex}: ${v.details}`);
        if (isVerbose && v.sentence) {
          console.log(`    Context: "${v.sentence}"`);
        }
      }
    }
  }

  process.exit(result.passed ? 0 : 1);
}

if (require.main === module) {
  runCli();
}

module.exports = {
  isConfirmedCandidateField,
  ClaimVerifier,
  verifyDraftAgainstDossier,
  extractEntities,
  splitSentences,
  extractClaimPhrases,
  normalizeArabicForComparison,
  mentionsStandaloneC,
  mentionsGoLang,
  isToolMentionNegated,
  provesLanguageInClause,
  TECH_CATALOG,
  techMatchesText,
  VIOLATION_CODES
};
