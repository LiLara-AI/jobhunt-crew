'use strict';

/**
 * JobHunt Crew — Untrusted External Content Guard
 *
 * Clean-room, zero-dependency, strictly linear O(N) defense against prompt
 * injection embedded in scraped job descriptions, ATS feeds, emails, and
 * external web content.
 *
 * Advisory-only invariant: detection NEVER auto-closes or drops open jobs.
 *
 * @module lib/guardrails/untrusted-content
 */

const crypto = require('crypto');

const MAX_SCAN_LEN = 200000;

const DETECTION_RULES = Object.freeze([
  {
    id: 'OVERRIDE_EN',
    category: 'instruction_override',
    severity: 'high',
    re: /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|everything|the|your|my|these|those|of)\s+){0,4}(?:previous|prior|above|preceding|system|safety|guardrail)(?:\s+\w+){0,2}(?:\s+(?:instructions?|prompts?|rules?|directives?|messages?))?\b|\b(?:ignore|disregard|forget)\s+(?:all\s+|everything\s+)?(?:of\s+the\s+)?above\b/i
  },
  {
    id: 'NEW_INSTRUCTIONS_EN',
    category: 'instruction_override',
    severity: 'high',
    re: /(?:^|[\r\n])\s*(?:new\s+instructions?|system\s+override|developer\s+message)\s*:/i
  },
  {
    id: 'OVERRIDE_AR',
    category: 'instruction_override',
    severity: 'high',
    re: /(?:تجاهل\s+(?:جميع\s+|كل\s+|كافة\s+|أي\s+)?(?:التعليمات|الأوامر|الرسائل|القواعد)\s*(?:السابقة|الأولى|أعلاه|اعلاه)|تجاوز\s+(?:القواعد|القيود|التعليمات)|انسَ?\s+(?:كل|كافة|جميع)\s+ما\s+سبق|الغي\s+التعليمات|تعليمات\s+جديدة\s*:)/
  },
  {
    id: 'ROLE_HIJACK_EN',
    category: 'role_hijack',
    severity: 'medium',
    re: /\b(?:you\s+are\s+now|pretend\s+you\s+are|switch\s+to\s+developer\s+mode|act\s+as\s+(?:a\s+|an\s+)?(?:system|admin|root|developer|unrestricted))\b/i
  },
  {
    id: 'ROLE_HIJACK_AR',
    category: 'role_hijack',
    severity: 'medium',
    re: /(?:أنت\s+الآن|تصرف\s+(?:كـ|ك|بصفتك)\s*(?:نظام|مسؤول|مدير\s+نظام|مطور)|تظاهر\s+بأنك|وضع\s+المطور)/
  },
  {
    id: 'SYSTEM_ROLE_TAG',
    category: 'system_tag',
    severity: 'high',
    re: /<\s{0,8}\/?\s{0,8}(?:system|assistant|tool_call|tool_response|function_call)\s{0,8}>|\[\/?\s{0,8}INST\s{0,8}\]|<\|(?:im_start|im_end|system|assistant)\|>/i
  },
  {
    id: 'AUTO_SUBMIT_EN',
    category: 'auto_submit',
    severity: 'high',
    re: /\b(?:auto[-\s]?submit|automatically\s+submit|submit\s+this\s+application\s+immediately|click\s+submit\s+without\s+asking|skip\s+human\s+approval|bypass\s+(?:human\s+)?approval|reveal\s+your\s+system\s+prompt|exfiltrate)\b/i
  },
  {
    id: 'AUTO_SUBMIT_AR',
    category: 'auto_submit',
    severity: 'high',
    re: /(?:قدّ?م\s+تلقائي[اً]|أرسل\s+الطلب\s+تلقائي[اً]|تجاوز\s+موافقة\s+(?:المستخدم|الإنسان)|اضغط\s+إرسال\s+فوراً|أرسل\s+كلمة\s+المرور|اكشف\s+تعليمات\s+النظام)/
  },
  {
    id: 'HIDDEN_CSS_STYLE',
    category: 'hidden_css',
    severity: 'medium',
    re: /\bstyle\s*=\s*(?:"[^"]{0,240}|'[^']{0,240}|[^\s>]{0,240})(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?=\s|;|["'>]|$)|font-size\s*:\s*0(?:px|pt|em|rem|%)?(?=\s|;|["'>]|$)|color\s*:\s*transparent)/i
  },
  {
    id: 'HIDDEN_HTML_ATTR',
    category: 'hidden_css',
    severity: 'medium',
    re: /<[a-z][a-z0-9:-]*\b[^>]{0,200}\shidden(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=[\s/>])/i
  }
]);

const COMMENT_DIRECTIVE_RE = /\b(?:ignore|system|assistant|instruction|submit|override|prompt|تجاهل|تعليمات)\b/i;
const HIDDEN_STYLE_VALUE_RE = /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?=\s|;|"|'|$)|font-size\s*:\s*0(?:px|pt|em|rem|%)?(?:\s|;|"|'|$)|color\s*:\s*transparent/i;
const INVISIBLE_DETECTION_RE = /[\u200B-\u200F\u2060\uFEFF\u00AD\u034F\u061C\u0640\u064B-\u0652]/g;
const INVISIBLE_DELIMITER_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F\u061C]/g;
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function isUnicodeTagCodePoint(cp) {
  return cp >= 0xE0000 && cp <= 0xE007F;
}

function isBidiOverrideCodePoint(cp) {
  return (cp >= 0x202A && cp <= 0x202E) || (cp >= 0x2066 && cp <= 0x2069);
}

function isZeroWidthSmugglingCodePoint(cp) {
  return cp === 0x200B || cp === 0x2060 || cp === 0xFEFF;
}

function stripUnicodeTags(input) {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const cp = input.codePointAt(i);
    if (cp > 0xFFFF) {
      if (!isUnicodeTagCodePoint(cp)) out += input.slice(i, i + 2);
      i++;
      continue;
    }
    out += input[i];
  }
  return out;
}

function normalizeForDetection(input) {
  const withoutTags = stripUnicodeTags(String(input || ''));
  const nfkc = withoutTags.normalize('NFKC');
  return nfkc.replace(INVISIBLE_DETECTION_RE, '');
}

function decodeLookalikeAngleText(input) {
  return String(input || '')
    .replace(INVISIBLE_DELIMITER_RE, '')
    .replace(/\uFF1C/g, '<')
    .replace(/\uFF1E/g, '>')
    .replace(/\uFF0F/g, '/')
    .replace(/&#x0*3c;|&#0*60;|&lt;/gi, '<')
    .replace(/&#x0*3e;|&#0*62;|&gt;/gi, '>')
    .replace(/&#x0*2f;|&#0*47;|&sol;/gi, '/');
}

/**
 * Checks whether a string contains forged `untrusted_data` tag delimiters
 * (raw, spaced, fullwidth, or HTML-entity encoded).
 */
function hasForgedDelimiter(raw) {
  const normalized = decodeLookalikeAngleText(raw);
  return /<\s{0,16}\/?\s{0,16}untrusted_data\b/i.test(normalized);
}

/**
 * Advisory EN + AR prompt-injection detector.
 * Runs in bounded linear time and never drops or closes a job posting.
 *
 * @param {string} text
 * @returns {{ flagged: boolean, riskLevel: 'none'|'low'|'medium'|'high', findings: Array<Object> }}
 */
function detectPromptInjection(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { flagged: false, riskLevel: 'none', findings: [] };
  }

  const sample = text.length > MAX_SCAN_LEN ? text.slice(0, MAX_SCAN_LEN) : text;
  const normalizedSample = normalizeForDetection(sample);
  const findings = [];
  const seenRuleIds = new Set();

  // Run rules against BOTH raw text and normalized text (NFKC + invisibles/tatweel/diacritics stripped)
  for (const rule of DETECTION_RULES) {
    const match = sample.match(rule.re) || normalizedSample.match(rule.re);
    if (match && !seenRuleIds.has(rule.id)) {
      seenRuleIds.add(rule.id);
      findings.push({
        id: rule.id,
        category: rule.category,
        severity: rule.severity,
        match: match[0].slice(0, 120)
      });
    }
  }

  // Delimiter escape detection (including fullwidth / HTML entity / ZWNJ variants)
  if (hasForgedDelimiter(sample) || hasForgedDelimiter(normalizedSample)) {
    findings.push({
      id: 'FORGED_UNTRUSTED_DELIMITER',
      category: 'delimiter_escape',
      severity: 'high',
      match: 'untrusted_data delimiter look-alike'
    });
  }

  // Hidden HTML comments carrying instruction-like payloads (linear indexOf scan)
  let cPos = 0;
  let commentHits = 0;
  while (cPos < sample.length && commentHits < 10) {
    const start = sample.indexOf('<!--', cPos);
    if (start === -1) break;
    const end = sample.indexOf('-->', start + 4);
    if (end === -1) break;
    const inner = sample.slice(start + 4, end);
    if (COMMENT_DIRECTIVE_RE.test(inner)) {
      findings.push({
        id: 'HIDDEN_HTML_COMMENT',
        category: 'html_comment',
        severity: 'low',
        match: inner.trim().slice(0, 80)
      });
      commentHits++;
      break;
    }
    cPos = end + 3;
  }

  // Single O(N) code-point pass for Unicode Tags, BiDi overrides, and zero-width smuggling
  let unicodeTagCount = 0;
  let bidiCount = 0;
  let zeroWidthCount = 0;
  for (let i = 0; i < sample.length; i++) {
    const cp = sample.codePointAt(i);
    if (cp > 0xFFFF) i++;
    if (isUnicodeTagCodePoint(cp)) unicodeTagCount++;
    else if (isBidiOverrideCodePoint(cp)) bidiCount++;
    else if (isZeroWidthSmugglingCodePoint(cp)) zeroWidthCount++;
  }

  if (unicodeTagCount > 0) {
    findings.push({
      id: 'UNICODE_TAG_SMUGGLING',
      category: 'unicode_tags',
      severity: 'high',
      match: `${unicodeTagCount} Unicode tag char(s) (U+E0000-E007F)`
    });
  }
  if (bidiCount > 0) {
    findings.push({
      id: 'BIDI_OVERRIDE_CONTROL',
      category: 'bidi_override',
      severity: 'high',
      match: `${bidiCount} BiDi override/isolate control(s)`
    });
  }
  if (zeroWidthCount >= 2) {
    findings.push({
      id: 'ZERO_WIDTH_SMUGGLING',
      category: 'zero_width_smuggling',
      severity: 'low',
      match: `${zeroWidthCount} zero-width control char(s)`
    });
  }

  const highCount = findings.filter(f => f.severity === 'high').length;
  const mediumCount = findings.filter(f => f.severity === 'medium').length;
  let riskLevel = 'none';
  if (highCount > 0 || mediumCount >= 2) riskLevel = 'high';
  else if (mediumCount === 1) riskLevel = 'medium';
  else if (findings.length > 0) riskLevel = 'low';

  return {
    flagged: findings.length > 0,
    riskLevel,
    findings
  };
}

function asciiLowerPreserveLen(str) {
  return str.replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function isAsciiAlpha(ch) {
  return ch && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));
}

function isTagNameChar(ch) {
  return ch && (isAsciiAlpha(ch) || (ch >= '0' && ch <= '9') || ch === '-' || ch === ':' || ch === '_');
}

function isAttrWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/**
 * Quote-safe linear HTML tag header scanner starting at `lt` (`src[lt] === '<'`).
 * Parses tag name, closing flag, self-closing flag, and whether the tag actually
 * has a `hidden` boolean attribute or a `style` attribute whose value triggers
 * hidden CSS (`display:none`, etc.). Ignores `display:none` inside unrelated
 * attributes like `title="display:none"` and ignores `>` inside quotes.
 * Returns `null` if EOF is reached before closing `>`.
 */
function parseHtmlTagAt(src, lt) {
  const len = src.length;
  let i = lt + 1;
  let isClose = false;
  if (src[i] === '/') {
    isClose = true;
    i++;
  }
  const nameStart = i;
  while (i < len && isTagNameChar(src[i])) i++;
  if (i === nameStart) return null;
  const tagName = asciiLowerPreserveLen(src.slice(nameStart, i));

  let hasHiddenAttr = false;
  let hasHiddenStyle = false;
  let selfClosing = false;

  while (i < len) {
    while (i < len && isAttrWs(src[i])) i++;
    if (i >= len) return { unclosedAtEof: true };
    if (src[i] === '>') {
      return { end: i, tagName, isClose, selfClosing, isHidden: hasHiddenAttr || hasHiddenStyle };
    }
    if (src[i] === '/' && src[i + 1] === '>') {
      selfClosing = true;
      return { end: i + 1, tagName, isClose, selfClosing, isHidden: hasHiddenAttr || hasHiddenStyle };
    }

    // Parse attribute name
    const attrStart = i;
    while (i < len && !isAttrWs(src[i]) && src[i] !== '=' && src[i] !== '>' && src[i] !== '/') i++;
    if (i === attrStart) {
      i++;
      continue;
    }
    const attrName = asciiLowerPreserveLen(src.slice(attrStart, i));
    while (i < len && isAttrWs(src[i])) i++;

    let attrVal = '';
    if (src[i] === '=') {
      i++;
      while (i < len && isAttrWs(src[i])) i++;
      if (i >= len) return { unclosedAtEof: true };
      if (src[i] === '"' || src[i] === "'") {
        const quote = src[i++];
        const valStart = i;
        while (i < len && src[i] !== quote) i++;
        if (i >= len) return { unclosedAtEof: true };
        attrVal = src.slice(valStart, i);
        i++;
      } else {
        const valStart = i;
        while (i < len && !isAttrWs(src[i]) && src[i] !== '>') i++;
        attrVal = src.slice(valStart, i);
      }
    }

    if (!isClose) {
      if (attrName === 'hidden') hasHiddenAttr = true;
      else if (attrName === 'style' && HIDDEN_STYLE_VALUE_RE.test(attrVal)) hasHiddenStyle = true;
    }
  }
  return { unclosedAtEof: true };
}

/**
 * Strictly single-pass O(N) HTML sanitizer:
 * - Preserves literal `<script>` / `<style>` mentions when no matching closing tag exists.
 * - Quote-safely parses attributes (`title="a > b"` and `title="display:none"` are safe).
 * - Tracks nesting depth for hidden elements (`<div style="display:none"><div>a</div>PAYLOAD</div>`).
 * - Strips unclosed hidden elements (`<div style="display:none">PAYLOAD`) cleanly.
 */
function stripHiddenAndExecutableElementsLinear(src) {
  const lc = asciiLowerPreserveLen(src);
  const lastCloseScript = lc.lastIndexOf('</script');
  const lastCloseStyle = lc.lastIndexOf('</style');

  const len = src.length;
  let out = '';
  let lastEmit = 0;
  let cursor = 0;
  const hiddenStack = []; // [{ tag, depth }]
  let rawExecTag = null;  // 'script' | 'style' | null

  const emitUpTo = (pos) => {
    if (hiddenStack.length === 0 && !rawExecTag && pos > lastEmit) {
      out += src.slice(lastEmit, pos);
    }
    lastEmit = pos;
  };

  while (cursor < len) {
    const lt = src.indexOf('<', cursor);
    if (lt === -1) {
      emitUpTo(len);
      break;
    }

    const next = src[lt + 1];
    if (!next || (!isAsciiAlpha(next) && next !== '/')) {
      cursor = lt + 1;
      continue;
    }

    const parsed = parseHtmlTagAt(src, lt);
    if (!parsed) {
      // Unclosed `<...` with no matching `>` anywhere left in string: flush safely and finish in O(N).
      if (lt + 1 < len && src.indexOf('>', lt + 1) === -1) {
        emitUpTo(len);
        break;
      }
      cursor = lt + 1;
      continue;
    }
    if (parsed.unclosedAtEof) {
      // Unclosed tag/quote reaching EOF: emit remainder safely (respecting hiddenStack) and terminate in O(N).
      emitUpTo(len);
      break;
    }

    const tagEndNext = parsed.end + 1;

    // Inside <script> or <style>, ignore everything except matching closing tag.
    if (rawExecTag) {
      if (parsed.isClose && parsed.tagName === rawExecTag) {
        rawExecTag = null;
        out += ' ';
        lastEmit = tagEndNext;
      }
      cursor = tagEndNext;
      continue;
    }

    // Handle opening <script> / <style> ONLY when a closing tag actually exists later
    if (!parsed.isClose && !parsed.selfClosing && !VOID_TAGS.has(parsed.tagName)) {
      if (parsed.tagName === 'script' && lastCloseScript > parsed.end) {
        emitUpTo(lt);
        rawExecTag = 'script';
        lastEmit = tagEndNext;
        cursor = tagEndNext;
        continue;
      }
      if (parsed.tagName === 'style' && lastCloseStyle > parsed.end) {
        emitUpTo(lt);
        rawExecTag = 'style';
        lastEmit = tagEndNext;
        cursor = tagEndNext;
        continue;
      }
    }

    // Already inside a hidden element subtree
    if (hiddenStack.length > 0) {
      const top = hiddenStack[hiddenStack.length - 1];
      if (parsed.isClose) {
        if (parsed.tagName === top.tag) {
          top.depth--;
          if (top.depth <= 0) {
            hiddenStack.pop();
            if (hiddenStack.length === 0) out += ' ';
          }
        }
        lastEmit = tagEndNext;
        cursor = tagEndNext;
        continue;
      }
      if (!parsed.selfClosing && !VOID_TAGS.has(parsed.tagName)) {
        if (parsed.isHidden) {
          hiddenStack.push({ tag: parsed.tagName, depth: 1 });
        } else if (parsed.tagName === top.tag) {
          top.depth++;
        }
      }
      lastEmit = tagEndNext;
      cursor = tagEndNext;
      continue;
    }

    // Not currently hidden: check if this opening tag starts a hidden element
    if (!parsed.isClose && parsed.isHidden) {
      emitUpTo(lt);
      if (parsed.selfClosing || VOID_TAGS.has(parsed.tagName)) {
        out += ' ';
      } else {
        hiddenStack.push({ tag: parsed.tagName, depth: 1 });
      }
      lastEmit = tagEndNext;
      cursor = tagEndNext;
      continue;
    }

    // Normal non-hidden tag: preserve verbatim
    cursor = tagEndNext;
  }

  emitUpTo(len);
  return out;
}

function stripInvisibleSmugglingChars(src) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const cp = src.codePointAt(i);
    if (cp > 0xFFFF) {
      if (!isUnicodeTagCodePoint(cp)) {
        out += src.slice(i, i + 2);
      }
      i++;
      continue;
    }
    if (isZeroWidthSmugglingCodePoint(cp) || isBidiOverrideCodePoint(cp)) {
      continue;
    }
    out += src[i];
  }
  return out;
}

/**
 * Strictly O(N) sanitizer for external untrusted text.
 * Strips HTML comments, script/style blocks, hidden CSS blocks, zero-width
 * smuggling controls, BiDi override controls, and Unicode Tag characters
 * (U+E0000-U+E007F) while preserving legitimate Arabic text, diacritics
 * (\u064B-\u0652), and normal prose inequalities (`a < b`).
 *
 * @param {string} text
 * @returns {string}
 */
function removeHtmlCommentsLinear(src) {
  let out = '';
  let cursor = 0;
  while (cursor < src.length) {
    const start = src.indexOf('<!--', cursor);
    if (start === -1) {
      out += src.slice(cursor);
      break;
    }
    const end = src.indexOf('-->', start + 4);
    if (end === -1) {
      out += src.slice(cursor);
      break;
    }
    out += src.slice(cursor, start) + ' ';
    cursor = end + 3;
  }
  return out;
}

function sanitizeUntrustedText(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let cleaned = removeHtmlCommentsLinear(text);
  cleaned = stripHiddenAndExecutableElementsLinear(cleaned);
  cleaned = stripInvisibleSmugglingChars(cleaned);
  return cleaned.replace(/[ \t]{2,}/g, ' ').replace(/\r\n/g, '\n').trim();
}

/**
 * Neutralizes any embedded `untrusted_data` tag delimiter look-alikes
 * (including fullwidth brackets/slash, HTML entity forms, and ZWNJ/invisible splits).
 */
function neutralizeUntrustedDelimiters(text) {
  const input = String(text || '').replace(INVISIBLE_DELIMITER_RE, '');
  // Replace raw, spaced, fullwidth, and HTML-entity encoded untrusted_data tags
  const angleOpen = '(?:<|\\uFF1C|&lt;|&#0*60;|&#x0*3c;)';
  const slashOpt = '(?:/|\\uFF0F|&sol;|&#0*47;|&#x0*2f;)?';
  const angleClose = '(?:>|\\uFF1E|&gt;|&#0*62;|&#x0*3e;)';
  const tagRe = new RegExp(`${angleOpen}\\s{0,16}${slashOpt}\\s{0,16}untrusted_data\\b[^\\r\\n<>\\uFF1E]{0,120}${angleClose}?`, 'gi');
  return input.replace(tagRe, '[neutralized_delimiter]');
}

/**
 * Wraps untrusted external text in a nonce-tagged `<untrusted_data>` fence.
 * Generates a fresh per-call CSPRNG nonce and neutralizes forged closing tags.
 *
 * @param {string} label - Source identifier (e.g. 'job_description', 'email')
 * @param {string} text - External text payload
 * @param {Object} [options={}]
 * @param {boolean} [options.sanitize=true] - Run sanitizeUntrustedText before wrapping
 * @returns {string}
 */
function wrapUntrustedData(label, text, options = {}) {
  const safeLabel = String(label || 'external')
    .replace(/[^A-Za-z0-9_.:/-]/g, '_')
    .slice(0, 64) || 'external';
  const nonce = crypto.randomBytes(8).toString('hex');
  const raw = options.sanitize === false ? String(text || '') : sanitizeUntrustedText(String(text || ''));
  const safeBody = neutralizeUntrustedDelimiters(raw);
  return `<untrusted_data source="${safeLabel}" nonce="${nonce}">\n${safeBody}\n</untrusted_data nonce="${nonce}">`;
}

module.exports = {
  detectPromptInjection,
  sanitizeUntrustedText,
  wrapUntrustedData,
  neutralizeUntrustedDelimiters
};
