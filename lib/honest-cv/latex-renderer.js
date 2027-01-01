'use strict';

/**
 * JobHunt Crew — Safe ATS Single-Column LaTeX CV Renderer (6th Export Format)
 *
 * Clean-room, zero-dependency `.tex` emitter:
 * - Single-pass context-aware escaping (`escapeLatex`) neutralizing all TeX
 *   special characters, `^^` hex trigraphs, control/BiDi chars, and dangerous
 *   directives (`\write18`, `\input`, `\include`, `\openout`, `\catcode`, `\def`).
 * - Strict URL protocol allowlist (`http:`, `https:`, `mailto:`) via `escapeLatexUrl`.
 * - Routes strictly through quarantined `buildCvModel()` so unconfirmed `[CONFIRM]`
 *   fields, employers, degrees, certifications, skills, and claims never leak.
 * - Emits XeLaTeX `polyglossia`/`bidi` preamble for Arabic/RTL documents.
 * - Never invokes any shell TeX compiler.
 *
 * @module lib/honest-cv/latex-renderer
 */

const DANGEROUS_DIRECTIVES_RE = /\\(write18|immediate|input|include|openout|openin|read|closein|closeout|newwrite|newread|catcode|def|edef|xdef|gdef|let|futurelet|expandafter|csname|endcsname|special|pdfobj|ShellEscape|directlua|luaexec|scantokens|everyeof|lowercase|uppercase|font|shipout|usepackage|documentclass|renewcommand|newcommand|providecommand)\b/gi;

const CONTROL_AND_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const LATEX_CHAR_MAP = Object.freeze({
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  '$': '\\$',
  '%': '\\%',
  '#': '\\#',
  '&': '\\&',
  '_': '\\_',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
  '<': '\\textless{}',
  '>': '\\textgreater{}',
  '|': '\\textbar{}'
});

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Escapes arbitrary untrusted text for safe inclusion in LaTeX documents.
 * Uses a single linear pass after stripping control/BiDi chars and neutralizing
 * dangerous TeX directive names and `^^` hex trigraph sequences.
 *
 * @param {*} input
 * @returns {string}
 */
function escapeLatex(input) {
  if (input === null || input === undefined) return '';
  let clean = String(input)
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_AND_BIDI_RE, '');

  // Break any dangerous directive keyword so even downstream text cannot look executable.
  clean = clean.replace(DANGEROUS_DIRECTIVES_RE, (_, kw) => `[neutralized-${kw}]`);

  // Neutralize TeX double-caret hex/char trigraphs (e.g. ^^5c, ^^41, ^^J) before escaping.
  let out = '';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '^' && clean[i + 1] === '^') {
      out += '\\textasciicircum{}\\textasciicircum{}';
      i += 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(LATEX_CHAR_MAP, ch)) {
      out += LATEX_CHAR_MAP[ch];
    } else if (ch === '\n') {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Validates and safely escapes a URL for use inside `\href{...}{...}` or `\url{...}`.
 * Allowlists only `http:`, `https:`, and `mailto:`. Returns `''` for any disallowed scheme.
 *
 * @param {*} rawUrl
 * @returns {string}
 */
function escapeLatexUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(CONTROL_AND_BIDI_RE, '').replace(/[\r\n]/g, '');
  if (!trimmed) return '';

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return '';
  }

  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    return '';
  }

  const normalized = parsed.toString();
  // Reject dangerous directive tokens in URL paths/queries as extra defense in depth.
  if (DANGEROUS_DIRECTIVES_RE.test(normalized)) {
    DANGEROUS_DIRECTIVES_RE.lastIndex = 0;
    return '';
  }
  DANGEROUS_DIRECTIVES_RE.lastIndex = 0;

  let escaped = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '^' && normalized[i + 1] === '^') {
      escaped += '\\%5E\\%5E';
      i += 1;
      continue;
    }
    if (ch === '%' || ch === '#' || ch === '&' || ch === '_' || ch === '{' || ch === '}' || ch === '$') {
      escaped += `\\${ch}`;
    } else if (ch === '\\') {
      escaped += '\\textbackslash{}';
    } else if (ch === '~') {
      // Preserve literal '~' inside \href URLs so personal homepages stay valid links
      escaped += '~';
    } else if (ch === '^') {
      escaped += '\\textasciicircum{}';
    } else {
      escaped += ch;
    }
  }
  return escaped;
}

function buildContactLatexLineFromModel(modelContact) {
  const raw = String(modelContact || '').trim();
  if (!raw) return '';
  const segments = raw.split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  const parts = [];
  for (const seg of segments) {
    if (/^https?:\/\//i.test(seg)) {
      const safeLink = escapeLatexUrl(seg);
      if (safeLink) parts.push(`\\href{${safeLink}}{${escapeLatex(seg)}}`);
    } else if (/^mailto:/i.test(seg) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(seg)) {
      const mailUrl = seg.toLowerCase().startsWith('mailto:') ? seg : `mailto:${seg}`;
      const safeMail = escapeLatexUrl(mailUrl);
      if (safeMail) parts.push(`\\href{${safeMail}}{${escapeLatex(seg)}}`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(seg)) {
      // Strictly drop any disallowed URL scheme (e.g. javascript:, data:, file:, ftp:)
      continue;
    } else {
      parts.push(escapeLatex(seg));
    }
  }
  return parts.join(' \\textbar\\ ');
}

function isArabicMode(options = {}) {
  const tpl = typeof options.template === 'string' ? options.template.trim().toLowerCase() : '';
  return Boolean(
    options.rtl ||
    options.arabic ||
    options.language === 'ar' ||
    options.lang === 'ar' ||
    tpl === 'arabic-rtl'
  );
}

/**
 * Renders a quarantined, single-column ATS-safe LaTeX CV document.
 *
 * @param {Object} cvData Candidate dossier or CV payload
 * @param {Object} [options]
 * @param {string} [options.language] `'en'` or `'ar'`
 * @param {string} [options.template] Template ID (`'arabic-rtl'` triggers XeLaTeX RTL preamble)
 * @param {string} [options.pageSize] `'A4'` or `'Letter'`
 * @returns {string} Complete `.tex` source document
 */
function renderLatexCv(cvData, options = {}) {
  // Lazy require to avoid circular initialization with doc-generator.js.
  const { buildCvModel } = require('./doc-generator');
  const { cvLabels } = require('./cv-labels');
  const rtl = isArabicMode(options);
  const pageSize = String(options.pageSize || (rtl ? 'A4' : 'A4')).toLowerCase() === 'letter' ? 'letterpaper' : 'a4paper';
  const model = buildCvModel(cvData, { ...options, rtl });
  const labels = cvLabels(model.language);

  const lines = [];
  if (rtl) {
    lines.push(
      '% JobHunt Crew — Safe Single-Column ATS LaTeX CV (Arabic RTL)',
      '% Compile locally with XeLaTeX (do NOT enable shell-escape):',
      '%   xelatex -no-shell-escape cv.tex',
      `\\documentclass[10pt,${pageSize}]{article}`,
      `\\usepackage[margin=16mm]{geometry}`,
      `\\usepackage[hidelinks]{hyperref}`,
      `\\usepackage{enumitem}`,
      `\\usepackage{fontspec}`,
      `\\usepackage{polyglossia}`,
      `\\setmainlanguage{arabic}`,
      `\\setotherlanguage{english}`,
      `\\newfontfamily\\arabicfont[Script=Arabic]{Amiri}`,
      `\\pagestyle{empty}`,
      `\\setlength{\\parindent}{0pt}`,
      `\\setlength{\\parskip}{3pt}`,
      `\\setlist[itemize]{nosep,rightmargin=1.4em,leftmargin=0pt}`,
      `\\begin{document}`
    );
  } else {
    lines.push(
      '% JobHunt Crew — Safe Single-Column ATS LaTeX CV',
      '% Compile locally with pdfLaTeX or XeLaTeX (do NOT enable shell-escape):',
      '%   pdflatex -no-shell-escape cv.tex',
      `\\documentclass[10pt,${pageSize}]{article}`,
      `\\usepackage[utf8]{inputenc}`,
      `\\usepackage[T1]{fontenc}`,
      `\\usepackage[margin=16mm]{geometry}`,
      `\\usepackage[hidelinks]{hyperref}`,
      `\\usepackage{enumitem}`,
      `\\pagestyle{empty}`,
      `\\setlength{\\parindent}{0pt}`,
      `\\setlength{\\parskip}{3pt}`,
      `\\setlist[itemize]{nosep,leftmargin=1.4em}`,
      `\\begin{document}`
    );
  }

  // Header
  if (model.name) {
    lines.push(`{\\LARGE \\textbf{${escapeLatex(model.name)}}}\\\\[2pt]`);
  }
  if (model.title) {
    lines.push(`{\\large ${escapeLatex(model.title)}}\\\\[2pt]`);
  }
  const contactLine = buildContactLatexLineFromModel(model.contact);
  if (contactLine) {
    lines.push(`{\\small ${contactLine}}\\\\[6pt]`);
  }

  const pushSection = (heading) => {
    lines.push('', `\\section*{${escapeLatex(heading)}}`, '\\hrule\\vspace{4pt}');
  };

  if (model.summary) {
    pushSection(labels.summary);
    lines.push(escapeLatex(model.summary));
  }

  if (model.experience.length > 0) {
    pushSection(labels.experience);
    for (const role of model.experience) {
      if (role.heading) {
        lines.push(`\\textbf{${escapeLatex(role.heading)}}\\\\`);
      }
      if (role.meta) {
        lines.push(`{\\small\\textit{${escapeLatex(role.meta)}}}\\\\`);
      }
      if (role.intro) lines.push(`${escapeLatex(role.intro)}\\\\`);
      if (role.bullets.length > 0) {
        lines.push('\\begin{itemize}');
        for (const bullet of role.bullets) {
          lines.push(`  \\item {} ${escapeLatex(bullet)}`);
        }
        lines.push('\\end{itemize}');
      }
      lines.push('\\vspace{4pt}');
    }
  }

  if (model.education.length > 0) {
    pushSection(labels.education);
    lines.push('\\begin{itemize}');
    for (const edu of model.education) {
      lines.push(`  \\item {} ${escapeLatex(edu)}`);
    }
    lines.push('\\end{itemize}');
  }

  if (model.certifications.length > 0) {
    pushSection(labels.certifications);
    lines.push('\\begin{itemize}');
    for (const cert of model.certifications) {
      lines.push(`  \\item {} ${escapeLatex(cert)}`);
    }
    lines.push('\\end{itemize}');
  }

  if (model.skills.length > 0) {
    pushSection(labels.skills);
    lines.push(model.skills.map(escapeLatex).join(', '));
  }

  if (model.body.length > 0) {
    lines.push('');
    for (const line of model.body) {
      lines.push(`${escapeLatex(line)}\\\\`);
    }
  }

  lines.push('', '\\end{document}', '');
  return lines.join('\n');
}

module.exports = {
  escapeLatex,
  escapeLatexUrl,
  renderLatexCv,
  DANGEROUS_DIRECTIVES_RE
};
