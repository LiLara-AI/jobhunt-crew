'use strict';

/**
 * JobHunt Crew — Candidate-Isolated Blind Review Panel
 *
 * Implements:
 * 1. CandidateScrubber: De-identification and PII stripping (name, email, phone, salary floor, claim IDs).
 * 2. BlindReviewContextBuilder: Isolated prompt and payload assembler for the Critic agent.
 * 3. AuditIsolation: Deterministic check guaranteeing zero candidate leakage into reviewer context.
 * 4. DualPersonaEvaluator: Recruiter + Hiring Manager evaluator supporting Standard and Fast Lane modes.
 * 5. BlindReviewPanel: Top-level facade.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

function buildSalaryRegex(amount) {
  const norm = normalizeReviewDigits(String(amount || '')).replace(/\u066B/g, '.').replace(/[,\u066C\uFF0C\s\u00A0'’]/g, '');
  const parts = norm.match(/^(\d+)(?:\.(\d+))?$/);
  if (!parts) return null;
  const intDigits = parts[1];
  const decDigits = (parts[2] || '').replace(/0+$/, '');
  const digitClass = (d) => {
    const code = d.charCodeAt(0) - 48;
    if (code < 0 || code > 9) return escapeReviewRegExp(d);
    return `[${d}${String.fromCharCode(0x0660 + code)}${String.fromCharCode(0x06F0 + code)}${String.fromCharCode(0xFF10 + code)}]`;
  };
  const sep = '[,.\u066C\uFF0C\uFF0E\\s\\u00A0\'’]?';
  const intBody = intDigits.split('').map((d, i) => {
    const rem = intDigits.length - i;
    return (i > 0 && rem % 3 === 0 ? sep : '') + digitClass(d);
  }).join('');
  const decBody = decDigits
    ? `[.,\\u066B\\uFF0C\\uFF0E]${decDigits.split('').map(digitClass).join('')}[0\\u0660\\u06F0\\uFF10]*`
    : '(?:[.,\\u066B\\uFF0C\\uFF0E][0\\u0660\\u06F0\\uFF10]+)?';
  return new RegExp(`(?<![0-9\\u0660-\\u0669\\u06F0-\\u06F9\\uFF10-\\uFF19])${intBody}${decBody}(?![0-9\\u0660-\\u0669\\u06F0-\\u06F9\\uFF10-\\uFF19])`, 'g');
}

const REVIEW_INVISIBLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function cleanReviewText(str) {
  return String(str || '').normalize('NFKC').replace(REVIEW_INVISIBLE_RE, '');
}

function collectPayloadStrings(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  if (typeof val !== 'object') return String(val);
  if (Array.isArray(val)) return val.map(collectPayloadStrings).filter(Boolean).join('\n');
  return Object.values(val).map(collectPayloadStrings).filter(Boolean).join('\n');
}

function buildFlexibleNameRegex(cleanName, isCjk) {
  if (isCjk) {
    const chars = [...String(cleanName || '').replace(/\s+/g, '')].map(escapeReviewRegExp);
    if (chars.length === 0) return null;
    return new RegExp(chars.join('\\s*'), 'giu');
  }
  const parts = String(cleanName || '').trim().split(/\s+/).filter(Boolean).map(escapeReviewRegExp);
  if (parts.length === 0) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])${parts.join('\\s+')}(?![\\p{L}\\p{N}])`, 'giu');
}

function normalizeReviewDigits(str) {
  return cleanReviewText(str)
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
}

function escapeReviewRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class CandidateScrubber {
  /**
   * Scrubs candidate personal identifiers and internal claim tags from text.
   * @param {string} text Text to scrub
   * @param {Object} dossier Candidate dossier
   * @returns {string} Sanitized text
   */
  static scrubAll(text, dossier = null) {
    if (!text || typeof text !== 'string') return '';
    // Normalize NFKC and strip invisible zero-width / BiDi / soft-hyphen characters upfront so obfuscated PII is always caught.
    let scrubbed = cleanReviewText(text);

    // 1. Remove internal claim IDs and [CONFIRM] tags
    scrubbed = scrubbed.replace(/\[(?:CLM|C|ALX|MV)-\d+\]/gi, '');
    scrubbed = scrubbed.replace(/\[\s*CONFIRM\b[^\]\n]{0,80}\]/gi, '');

    // 2. Remove standard email (incl. +tag), phone (incl. Arabic-Indic digits & parenthesized area codes), LinkedIn & personal URL patterns
    scrubbed = scrubbed.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gi, '[email]');
    scrubbed = scrubbed.replace(/(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/[^\s),;|]+/gi, '[profile_url]');
    scrubbed = scrubbed.replace(/[+\uFF0B]?[(\uFF08]?[0-9\u0660-\u0669\u06F0-\u06F9\uFF10-\uFF19][0-9\u0660-\u0669\u06F0-\u06F9\uFF10-\uFF19\s().\-\uFF08\uFF09\uFF0D\uFF0E\u2212\u2010-\u2014\u034F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]{7,}[0-9\u0660-\u0669\u06F0-\u06F9\uFF10-\uFF19]/g, (m) => (normalizeReviewDigits(m).replace(/\D/g, '').length >= 9 ? '[phone]' : m));

    // 3. Remove specific candidate profile values if dossier is provided
    if (dossier && dossier.candidate) {
      const { name, email, phone, location, linkedin, website, salaryFloor } = dossier.candidate;
      if (name) {
        const cleanName = cleanReviewText(name).trim();
        if (cleanName) {
          const flexRe = buildFlexibleNameRegex(cleanName, HAS_CJK_RE.test(cleanName));
          if (flexRe) scrubbed = scrubbed.replace(flexRe, 'Candidate');
          if (!HAS_CJK_RE.test(cleanName)) {
            // Individual name tokens (first/last), word-boundary bounded
            // so "Ann" never mangles "annual" and "Ali" never mangles "alignment".
            const nameTokens = cleanName.split(/\s+/).filter(t => t.length > 2 && !/^(dr|mr|ms|mrs|prof)\.?$/i.test(t));
            for (const token of nameTokens) {
              const esc = escapeReviewRegExp(token);
              scrubbed = scrubbed.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'giu'), 'Candidate');
            }
          }
          const rawParts = cleanName.split(/\s+/).filter(Boolean);
          if (rawParts.length >= 2) {
            const compactName = rawParts.join('');
            const cEsc = escapeReviewRegExp(compactName);
            if (compactName.length >= 5 || HAS_CJK_RE.test(compactName)) {
              scrubbed = scrubbed.replace(new RegExp(cEsc, 'giu'), 'Candidate');
            } else if (compactName.length >= 3) {
              scrubbed = scrubbed.replace(new RegExp(`(?<![\\p{L}\\p{N}])${cEsc}(?![\\p{L}\\p{N}])`, 'giu'), 'Candidate');
            }
          }
        }
      }
      if (email) {
        const cleanEmail = cleanReviewText(email).trim();
        if (cleanEmail) {
          const esc = escapeReviewRegExp(cleanEmail);
          scrubbed = scrubbed.replace(new RegExp(`(?<![\\w.+-])${esc}(?![\\w.-])`, 'gi'), '[email]');
        }
      }
      if (phone) {
        const cleanPhone = cleanReviewText(phone).trim();
        if (cleanPhone) {
          const esc = escapeReviewRegExp(cleanPhone);
          scrubbed = scrubbed.replace(new RegExp(`(?<!\\d)${esc}(?!\\d)`, 'gi'), '[phone]');
        }
      }
      if (linkedin && cleanReviewText(linkedin).trim().length >= 6) {
        const esc = escapeReviewRegExp(cleanReviewText(linkedin).trim());
        scrubbed = scrubbed.replace(new RegExp(esc, 'gi'), '[profile_url]');
      }
      if (website && cleanReviewText(website).trim().length >= 6) {
        const esc = escapeReviewRegExp(cleanReviewText(website).trim());
        scrubbed = scrubbed.replace(new RegExp(esc, 'gi'), '[website]');
      }
      if (location && cleanReviewText(location).trim().length >= 4) {
        const esc = escapeReviewRegExp(cleanReviewText(location).trim());
        scrubbed = scrubbed.replace(new RegExp(esc, 'gi'), '[location]');
      }
      if (salaryFloor && salaryFloor.minimumBase) {
        const salRe = buildSalaryRegex(salaryFloor.minimumBase);
        if (salRe) scrubbed = scrubbed.replace(salRe, '[confidential_salary]');
      }
    }

    // 4. Remove internal claim tags in dossier claims list (both raw and bracket-stripped forms)
    if (dossier && Array.isArray(dossier.claims)) {
      for (const clm of dossier.claims) {
        if (clm.id) {
          const rawId = String(clm.id).trim();
          const bare = rawId.replace(/^\[|\]$/g, '').trim();
          for (const tok of new Set([rawId, bare].filter(Boolean))) {
            const esc = escapeReviewRegExp(tok);
            scrubbed = scrubbed.replace(new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'gi'), '');
          }
        }
      }
    }

    return scrubbed.replace(/\s{2,}/g, ' ').trim();
  }
}

class BlindReviewContextBuilder {
  /**
   * Constructs the candidate-isolated review payload for Critic agent evaluation.
   * @param {Object} jobDescription Job requirements
   * @param {Object} draftDocument Draft object { type: 'cv'|'cover_letter', content: string }
   * @param {Object} options Mode and options
   */
  static buildReviewPayload(jobDescription, draftDocument, options = {}) {
    const mode = options.mode || 'standard'; // 'standard' or 'fast_lane'
    const dossier = options.dossier || null;

    // Always scrub draft text unconditionally (even when dossier is omitted)
    const content = CandidateScrubber.scrubAll(draftDocument.content || '', dossier);

    return {
      mode,
      jobDescription: {
        title: jobDescription.title || '',
        company: jobDescription.company || '',
        // Job records carry the posting text as `description`.
        requirementsText: jobDescription.requirementsText || jobDescription.description || ''
      },
      draft: {
        documentType: draftDocument.type || 'cv',
        content
      },
      reviewRubric: {
        recruiterCriteria: ['ats_keyword_density', 'clarity_and_formatting', 'seniority_alignment'],
        hiringManagerCriteria: ['technical_depth', 'architectural_evidence', 'business_impact']
      }
    };
  }

  /**
   * Audits review payload to guarantee zero candidate PII or internal claim leakage.
   * @param {Object} reviewPayload Assembled review payload
   * @param {Object} candidateDossier Candidate profile
   * @returns {{ isolated: boolean, leaks: string[] }}
   */
  static auditIsolation(reviewPayload, candidateDossier) {
    const rawStr = cleanReviewText(collectPayloadStrings(reviewPayload));
    const payloadStr = rawStr.toLowerCase();
    // Scope generic PII/location checks to draft content so employer contacts/cities in JDs never false-positive.
    const draftStr = (reviewPayload && typeof reviewPayload === 'object' && reviewPayload.draft !== undefined)
      ? cleanReviewText(collectPayloadStrings(reviewPayload.draft))
      : rawStr;
    const draftLow = draftStr.toLowerCase();
    const leaks = [];

    // Always check generic email/phone/LinkedIn patterns on draft even without a dossier
    if (/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(draftStr)) {
      leaks.push('Email address leaked into review payload');
    }
    if (/(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\//i.test(draftStr)) {
      leaks.push('LinkedIn profile URL leaked into review payload');
    }
    const draftNormDigits = normalizeReviewDigits(draftStr);
    const genPhones = draftNormDigits.match(/\+?\(?\d[\d\s().\-\u2212\u2010-\u2014]{7,}\d/g) || [];
    if (genPhones.some(m => m.replace(/\D/g, '').length >= 9)) {
      leaks.push('Phone number leaked into review payload');
    }

    if (!candidateDossier || !candidateDossier.candidate) {
      return { isolated: leaks.length === 0, leaks };
    }

    const { name, email, phone, location, linkedin, website, salaryFloor } = candidateDossier.candidate;

    if (name) {
      const cleanName = cleanReviewText(name).trim();
      let nameLeaked = false;
      if (cleanName) {
        const flexRe = buildFlexibleNameRegex(cleanName, HAS_CJK_RE.test(cleanName));
        nameLeaked = Boolean(flexRe && flexRe.test(rawStr));
        if (!nameLeaked) {
          const rawParts = cleanName.split(/\s+/).filter(Boolean);
          if (rawParts.length >= 2) {
            const compactName = rawParts.join('');
            const cEsc = escapeReviewRegExp(compactName);
            if (compactName.length >= 5 || HAS_CJK_RE.test(compactName)) {
              nameLeaked = payloadStr.includes(compactName.toLowerCase());
            } else if (compactName.length >= 3) {
              nameLeaked = new RegExp(`(?<![\\p{L}\\p{N}])${cEsc}(?![\\p{L}\\p{N}])`, 'iu').test(rawStr);
            }
          }
        }
      }
      if (nameLeaked) leaks.push('Candidate name leaked into review payload');
    }
    if (email) {
      const cleanEmail = cleanReviewText(email).trim().toLowerCase();
      if (cleanEmail && payloadStr.includes(cleanEmail)) {
        leaks.push('Candidate email leaked into review payload');
      }
    }
    if (phone) {
      const cleanPhone = cleanReviewText(phone).trim();
      const phoneDigits = normalizeReviewDigits(cleanPhone).replace(/\D/g, '');
      const payloadDigits = normalizeReviewDigits(rawStr).replace(/\D/g, '');
      if (cleanPhone && (payloadStr.includes(cleanPhone.toLowerCase()) || (phoneDigits.length >= 7 && payloadDigits.includes(phoneDigits)))) {
        leaks.push('Candidate phone leaked into review payload');
      }
    }
    if (linkedin) {
      const cleanLi = cleanReviewText(linkedin).trim().toLowerCase();
      if (cleanLi.length >= 6 && payloadStr.includes(cleanLi)) {
        leaks.push('Candidate LinkedIn URL leaked into review payload');
      }
    }
    if (website) {
      const cleanWeb = cleanReviewText(website).trim().toLowerCase();
      if (cleanWeb.length >= 6 && payloadStr.includes(cleanWeb)) {
        leaks.push('Candidate website leaked into review payload');
      }
    }
    if (location) {
      const cleanLoc = cleanReviewText(location).trim().toLowerCase();
      if (cleanLoc.length >= 4 && draftLow.includes(cleanLoc)) {
        leaks.push('Candidate location leaked into review payload');
      }
    }
    if (Array.isArray(candidateDossier.claims)) {
      for (const c of candidateDossier.claims) {
        if (c.id) {
          const rawId = String(c.id).trim();
          const bare = rawId.replace(/^\[|\]$/g, '').trim();
          if ([rawId, bare].filter(Boolean).some(tok => new RegExp(`(?<![A-Za-z0-9])${escapeReviewRegExp(tok)}(?![A-Za-z0-9])`, 'i').test(draftStr))) {
            leaks.push(`Internal claim ID ${c.id} leaked into review payload`);
          }
        }
      }
    }
    const salNum = salaryFloor && salaryFloor.minimumBase !== undefined ? Number(normalizeReviewDigits(String(salaryFloor.minimumBase)).replace(/\u066B/g, '.').replace(/[,\u066C\uFF0C\s\u00A0'’]/g, '')) : NaN;
    if (Number.isFinite(salNum) && salNum > 0) {
      const salRe = buildSalaryRegex(salaryFloor.minimumBase);
      if (salRe && salRe.test(draftStr)) {
        leaks.push('Candidate private salary floor leaked into review payload');
      }
    }

    return {
      isolated: leaks.length === 0,
      leaks
    };
  }
}

// Single shared weighting policy matching agents/critic.md (40% Recruiter / 60% Hiring Manager).
const APPROVAL_THRESHOLD = 4.0;
const PERSONA_MINIMUM = 3.0;
const RECRUITER_WEIGHT = 0.4;
const HIRING_MANAGER_WEIGHT = 0.6;
const MAX_REVISION_LOOPS = 2;
const { detectRoleFamily } = require('./role-playbooks');

// Filler words in job descriptions that say nothing about fit.
const JD_STOPWORDS = new Set([
  'with', 'that', 'this', 'from', 'have', 'will', 'your', 'their', 'they', 'them', 'what', 'when',
  'where', 'which', 'would', 'should', 'must', 'into', 'over', 'such', 'than', 'then', 'also', 'able',
  'both', 'each', 'more', 'most', 'other', 'some', 'were', 'been', 'being', 'about', 'across',
  'including', 'looking', 'seeking', 'strong', 'role', 'work', 'working', 'year', 'years',
  'experience', 'experienced', 'required', 'requirements', 'preferred', 'plus', 'ideal', 'candidate',
  'within', 'ability', 'proven', 'excellent', 'knowledge', 'understanding', 'responsibilities',
  'using', 'well', 'good', 'least', 'minimum', 'join', 'help', 'need', 'needs'
]);

const AR_STOPWORDS = new Set([
  'في', 'من', 'على', 'إلى', 'الى', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'تلك', 'الذي', 'التي',
  'الذين', 'أن', 'ان', 'إن', 'أو', 'او', 'كما', 'بين', 'خلال', 'حول', 'عند', 'بعد', 'قبل',
  'أكثر', 'لدى', 'يكون', 'تكون', 'العمل', 'وظيفة', 'دور', 'خبرة', 'سنوات', 'مطلوب', 'القدرة'
]);

const ACTION_VERBS = ['architected', 'reduced', 'engineered', 'led', 'maintained', 'cut', 'guided', 'built', 'optimized', 'developed', 'managed', 'mentored', 'delivered', 'launched', 'improved', 'increased', 'negotiated', 'owned', 'directed', 'designed'];
const ACTION_VERB_PATTERN = new RegExp(`\\b(?:${ACTION_VERBS.join('|')})\\b`, 'g');
const AR_ACTION_VERB_PATTERN = /(?:^|[\s،,.])(?:قاد|طوّر|طور|صمّم|صمم|بنى|أدار|ادار|قلّص|قلص|حسّن|حسن|أنشأ|انشأ|أطلق|اطلق|نفّذ|نفذ|درّب|درب|رفع|خفض|أسّس|اسس)(?=$|[\s،,.])/gu;

const CV_SECTIONS = [
  ['Experience', /\b(?:experience|employment|career history)\b|الخبرات|الخبرة\s+العملية/i],
  ['Education', /\b(?:education|university|bachelor|b\.?sc|m\.?sc|mba|ph\.?d)\b|التعليم|المؤهل|الشهادة|بكالوريوس|ماجستير/i],
  ['Skills', /\b(?:skills|competenc\w+)\b|المهارات|الكفاءات/i]
];

// 1.0 when nothing is found, 5.0 once `target` is reached. No floor: an empty
// or off-topic draft scores 1.0 on every criterion.
function scaleScore(found, target) {
  return Math.round((1 + 4 * Math.min(1, found / target)) * 10) / 10;
}

class DualPersonaEvaluator {
  /**
   * Evaluates draft content against job spec from Recruiter and Hiring Manager perspectives.
   */
  static evaluate(reviewPayload) {
    const jd = reviewPayload.jobDescription || {};
    const draft = reviewPayload.draft || {};
    const mode = reviewPayload.mode || 'standard';
    const text = draft.content || '';
    const jdText = `${jd.title || ''} ${jd.requirementsText || ''}`.trim();

    // 1. Recruiter Evaluation
    const recruiter = DualPersonaEvaluator.evaluateRecruiter(text, jdText, draft.documentType);

    // 2. Hiring Manager Evaluation
    const hiringManager = DualPersonaEvaluator.evaluateHiringManager(text, jdText);

    // Overall Score (40% Recruiter / 60% Hiring Manager, matching agents/critic.md)
    const overallScore = Math.round(((recruiter.score * RECRUITER_WEIGHT) + (hiringManager.score * HIRING_MANAGER_WEIGHT)) * 10) / 10;
    // Without job requirements, fit to the vacancy cannot be judged, so nothing is approved.
    const isApproved = recruiter.hasJobKeywords && overallScore >= APPROVAL_THRESHOLD &&
      recruiter.score >= PERSONA_MINIMUM && hiringManager.score >= PERSONA_MINIMUM;
    const verdict = isApproved ? 'APPROVE' : 'REQUEST_CHANGES';

    if (mode === 'fast_lane') {
      return {
        mode: 'fast_lane',
        verdict,
        overallScore,
        recruiterScore: recruiter.score,
        hiringManagerScore: hiringManager.score,
        topRecommendations: [
          ...recruiter.keyFeedback,
          ...hiringManager.keyFeedback
        ].slice(0, 3),
        timestamp: new Date().toISOString()
      };
    }

    return {
      mode: 'standard',
      verdict,
      overallScore,
      recruiter: {
        score: recruiter.score,
        criteriaScores: recruiter.criteria,
        strengths: recruiter.strengths,
        improvements: recruiter.improvements,
        feedback: recruiter.keyFeedback
      },
      hiringManager: {
        score: hiringManager.score,
        criteriaScores: hiringManager.criteria,
        strengths: hiringManager.strengths,
        improvements: hiringManager.improvements,
        feedback: hiringManager.keyFeedback
      },
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Distinct job keywords: words longer than 3 letters that are not filler,
   * plus short upper-case acronyms (AWS, SQL, PMP).
   */
  static extractJobKeywords(jdText) {
    const keywords = new Set();
    for (const raw of String(jdText || '').split(/[^\p{L}\p{N}+#.]+/u)) {
      if (!raw) continue;
      const word = raw.toLowerCase();
      const isArabic = /[\u0600-\u06FF]/.test(word);
      if (isArabic) {
        if (word.length >= 3 && !AR_STOPWORDS.has(word)) keywords.add(word);
      } else if ((word.length > 3 && !JD_STOPWORDS.has(word)) || /^[A-Z][A-Z0-9]{1,2}$/.test(raw)) {
        keywords.add(word);
      }
    }
    return [...keywords];
  }

  static evaluateRecruiter(draftText, jdText, documentType = 'cv') {
    const draftLower = draftText.toLowerCase();
    const draftWords = new Set(draftLower.split(/[^\p{L}\p{N}+#.]+/u).filter(Boolean));
    const strengths = [];
    const improvements = [];
    const wordCount = draftText.split(/\s+/).filter(Boolean).length;
    if (wordCount === 0) improvements.push('The draft is empty');

    // ATS keywords: long words may match inside a longer form ("architect" in
    // "architected"); short acronyms must match as whole words.
    const keywords = DualPersonaEvaluator.extractJobKeywords(jdText);
    const matched = keywords.filter(k => (k.length > 3 ? draftLower.includes(k) : draftWords.has(k)));
    const missing = keywords.filter(k => !matched.includes(k));
    const keywordDensity = keywords.length > 0 ? scaleScore(matched.length / keywords.length, 0.6) : 1.0;
    if (keywords.length === 0) {
      improvements.push('No job requirements were supplied, so fit to the vacancy cannot be assessed — provide the job description');
    } else {
      if (matched.length > 0) strengths.push(`Covers ${matched.length} of ${keywords.length} job keywords (${matched.slice(0, 6).join(', ')})`);
      if (missing.length > 0) improvements.push(`Job keywords not found in the draft: ${missing.slice(0, 10).join(', ')}`);
    }

    // Clarity: distinct action verbs (EN + AR), as whole words.
    const enVerbs = draftLower.match(ACTION_VERB_PATTERN) || [];
    const arVerbs = (draftText.match(AR_ACTION_VERB_PATTERN) || []).map(v => v.trim().replace(/^[،,.\s]+/, ''));
    const verbs = [...new Set([...enVerbs, ...arVerbs].filter(Boolean))];
    const clarityScore = scaleScore(verbs.length, 5);
    if (verbs.length >= 3) strengths.push(`Uses ${verbs.length} distinct action verbs (${verbs.slice(0, 6).join(', ')})`);
    else improvements.push('Few action verbs — open each point with what was done (led, built, reduced, delivered)');

    // Seniority alignment (EN + AR)
    const senioritySignals = [
      /principal|lead|staff|director|head|senior|manager|chief|vp\b|partner|مدير|رئيس|قائد|كبير|مهندس\s+أول|خبير/i,
      /\b\d+\+?\s*years?\b|\d+\+?\s*(?:سنوات|سنة|أعوام|عام)/i,
      /mentor|managed|supervised|team of|أشرف|أدار|قيادة\s+فريق|فريق\s+مكون/i
    ];
    const seniorityHits = senioritySignals.reduce((n, p) => n + (p.test(draftText) ? 1 : 0), 0);
    const seniorityScore = scaleScore(seniorityHits, 3);
    if (seniorityHits >= 2) strengths.push('Seniority is evident (title level, years of experience or team leadership)');
    else improvements.push('Seniority is not evident — no clear title level, years of experience or team leadership');

    if (documentType === 'cv' && wordCount > 0) {
      const missingSections = CV_SECTIONS.filter(([, pattern]) => !pattern.test(draftText)).map(([name]) => name);
      if (missingSections.length > 0) improvements.push(`Missing CV sections: ${missingSections.join(', ')}`);
    }

    const score = Math.round(((keywordDensity + clarityScore + seniorityScore) / 3) * 10) / 10;

    return {
      score,
      hasJobKeywords: keywords.length > 0,
      criteria: {
        ats_keyword_density: keywordDensity,
        clarity_and_formatting: clarityScore,
        seniority_alignment: seniorityScore
      },
      strengths,
      improvements,
      keyFeedback: improvements.length > 0 ? improvements : strengths
    };
  }

  static evaluateHiringManager(draftText, reqText) {
    const draftLower = draftText.toLowerCase();
    const countHits = (patterns) => patterns.reduce((n, p) => n + (p.test(draftLower) ? 1 : 0), 0);
    const strengths = [];
    const improvements = [];

    // Technical/domain depth calibrated to the actual JD role family (never hardcoded backend-only)
    const rolePlaybook = detectRoleFamily(reqText);
    const depthHits = countHits(rolePlaybook.depthPatterns);
    const jdKeywords = DualPersonaEvaluator.extractJobKeywords(reqText);
    const draftTokens = new Set(draftLower.split(/[^\p{L}\p{N}+#.]+/u).filter(Boolean));
    const reqMatched = jdKeywords.filter(k => (k.length > 3 ? draftLower.includes(k) : draftTokens.has(k)));
    const reqRatio = jdKeywords.length > 0 ? reqMatched.length / jdKeywords.length : 0;
    const rawDepthScore = scaleScore(depthHits, 4);
    const reqAlignScore = jdKeywords.length > 0 ? scaleScore(reqRatio, 0.55) : rawDepthScore;
    const techDepthScore = Math.round(((rawDepthScore * 0.6) + (reqAlignScore * 0.4)) * 10) / 10;
    if (depthHits >= 3) strengths.push(`Shows ${rolePlaybook.label} depth across ${depthHits} areas`);
    else improvements.push(`Little ${rolePlaybook.label} depth — ${rolePlaybook.guidance}`);
    if (jdKeywords.length > 0 && reqRatio < 0.35) {
      improvements.push(`Low JD requirement alignment (${reqMatched.length}/${jdKeywords.length}) for ${rolePlaybook.label}`);
    }

    // Evidence: quantified scale/outcome metrics of any kind (EN + AR).
    const evidenceHits = countHits([
      /billion|million|thousand|مليار|مليون|ألف|آلاف/,
      /\d+(?:\.\d+)?\s*(?:ms|%|٪|x\b|مللي)/,
      /\d{1,3}(?:,\d{3})+/,
      /\b\d+\+?\s*(?:users|customers|clients|requests|transactions|projects|teams|engineers|people|reports)\b|\d+\+?\s*(?:مستخدم|عميل|مشروع|فريق|مهندس|طلب)/,
      /\b\d+\+?\s*years?\b|\d+\+?\s*(?:سنوات|سنة|أعوام|عام)/
    ]);
    const scaleEvidenceScore = scaleScore(evidenceHits, 4);
    if (evidenceHits >= 2) strengths.push(`Results are quantified (${evidenceHits} kinds of metric)`);
    else if (evidenceHits === 1) improvements.push('Only one kind of quantified result — bring in more metrics from the verified dossier');
    else improvements.push('No quantified results — bring in metrics from the verified dossier');

    // Business impact & leadership (EN + AR)
    const impactHits = countHits([
      /savings|saved|revenue|expenditure|cost|zero downtime|budget|profit|growth|توفير|وفّر|تكاليف|إيراد|ميزانية|نمو/,
      /increased|reduced|improved|grew|delivered|launched|shipped|achieved|قلّص|قلص|خفض|حسّن|حسن|رفع|أطلق|نفّذ|حقق/,
      /led|managed|mentored|coached|hired|supervised|directed|owned|قاد|أدار|درّب|أشرف|أسّس/,
      /stakeholder|customer|client|partner|cross-functional|executive|board|عملاء|شركاء|فرق|إدارة\s+عليا/,
      /strategy|roadmap|vision|initiative|transformation|negotiat|استراتيجية|خارطة\s+طريق|مبادرة|تحوّل|تحول/
    ]);
    const businessImpactScore = scaleScore(impactHits, 4);
    if (impactHits >= 3) strengths.push('Business impact and ownership are stated');
    else improvements.push('Business impact is thin — state outcomes, ownership and who benefited');

    const score = Math.round(((techDepthScore + scaleEvidenceScore + businessImpactScore) / 3) * 10) / 10;

    return {
      score,
      criteria: {
        technical_depth: techDepthScore,
        architectural_evidence: scaleEvidenceScore,
        business_impact: businessImpactScore
      },
      strengths,
      improvements,
      keyFeedback: improvements.length > 0 ? improvements : strengths
    };
  }
}

class BlindReviewPanel {
  static evaluate(jobDescription, draftDocument, options = {}) {
    const payload = BlindReviewContextBuilder.buildReviewPayload(jobDescription, draftDocument, options);

    const audit = BlindReviewContextBuilder.auditIsolation(payload, options.dossier || null);
    if (!audit.isolated) {
      throw new Error(`BLIND_REVIEW_ISOLATION_FAILURE: Leaks detected: ${audit.leaks.join(', ')}`);
    }

    return DualPersonaEvaluator.evaluate(payload);
  }
}

/**
 * Builds a candidate-isolated structured brief for LLM dual-persona review.
 */
function buildBlindLlmReviewBrief(jobDescription, draftDocument, options = {}) {
  const payload = BlindReviewContextBuilder.buildReviewPayload(jobDescription, draftDocument, options);
  const audit = BlindReviewContextBuilder.auditIsolation(payload, options.dossier || null);
  if (!audit.isolated) {
    throw new Error(`BLIND_REVIEW_ISOLATION_FAILURE: Leaks detected: ${audit.leaks.join(', ')}`);
  }
  const playbook = detectRoleFamily(payload.jobDescription.requirementsText, payload.jobDescription.title);
  return {
    ...payload,
    roleFamily: playbook.id,
    roleGuidance: playbook.guidance,
    weights: { recruiter: RECRUITER_WEIGHT, hiringManager: HIRING_MANAGER_WEIGHT },
    maxRevisionLoops: MAX_REVISION_LOOPS,
    requiredOutputSchema: {
      recruiter: { score: '1.0-5.0', findings: [{ quote: 'verbatim span from draft', issue: 'string', fix: 'string' }] },
      hiringManager: { score: '1.0-5.0', findings: [{ quote: 'verbatim span from draft', issue: 'string', fix: 'string' }] }
    }
  };
}

/**
 * Validates structured blind-review output: enforces verbatim quote resolution
 * against the scrubbed draft and computes the canonical 40/60 score.
 */
function validateBlindReviewResponse(response, scrubbedDraftText, options = {}) {
  const draft = String(scrubbedDraftText || '');
  const loopCount = Number(options.revisionLoop || 0);
  const errors = [];
  if (!response || !response.recruiter || !response.hiringManager) {
    return { valid: false, errors: ['Missing recruiter or hiringManager section'] };
  }
  const rScore = Number(response.recruiter.score);
  const hScore = Number(response.hiringManager.score);
  if (!Number.isFinite(rScore) || rScore < 1 || rScore > 5) errors.push('recruiter.score must be 1.0..5.0');
  if (!Number.isFinite(hScore) || hScore < 1 || hScore > 5) errors.push('hiringManager.score must be 1.0..5.0');

  const checkQuotes = (persona, list) => {
    for (const f of (Array.isArray(list) ? list : [])) {
      const q = String((f && f.quote) || '').trim();
      if (!q || !draft.includes(q)) {
        errors.push(`${persona} finding quote not found verbatim in scrubbed draft: "${q.slice(0, 60)}"`);
      }
    }
  };
  checkQuotes('recruiter', response.recruiter.findings);
  checkQuotes('hiringManager', response.hiringManager.findings);

  const overallScore = (Number.isFinite(rScore) && Number.isFinite(hScore))
    ? Math.round(((rScore * RECRUITER_WEIGHT) + (hScore * HIRING_MANAGER_WEIGHT)) * 10) / 10
    : null;
  const valid = errors.length === 0;
  const approved = valid && overallScore !== null && overallScore >= APPROVAL_THRESHOLD && rScore >= PERSONA_MINIMUM && hScore >= PERSONA_MINIMUM;
  return {
    valid,
    errors,
    overallScore,
    verdict: approved ? 'APPROVE' : (loopCount >= MAX_REVISION_LOOPS ? 'MAX_LOOPS_REACHED' : 'REQUEST_CHANGES'),
    weights: { recruiter: RECRUITER_WEIGHT, hiringManager: HIRING_MANAGER_WEIGHT },
    canRevise: !approved && loopCount < MAX_REVISION_LOOPS
  };
}

module.exports = {
  RECRUITER_WEIGHT,
  HIRING_MANAGER_WEIGHT,
  MAX_REVISION_LOOPS,
  CandidateScrubber,
  BlindReviewContextBuilder,
  DualPersonaEvaluator,
  BlindReviewPanel,
  buildBlindLlmReviewBrief,
  validateBlindReviewResponse
};
