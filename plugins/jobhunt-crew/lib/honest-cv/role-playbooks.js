'use strict';

/**
 * JobHunt Crew — Role-Family Playbooks & JD Evidence Matrix
 *
 * Replaces backend-only regex heuristics with domain-calibrated competency
 * rubrics across 7 role families (+ general fallback), and builds a
 * JD requirement-to-verified-claim evidence matrix before drafting.
 *
 * @module lib/honest-cv/role-playbooks
 */

const { matchesBilingualTerm } = require('./bilingual-concepts');

const ROLE_PLAYBOOKS = Object.freeze({
  engineering: Object.freeze({
    id: 'engineering',
    label: 'Software & Platform Engineering',
    detectRe: /\b(?:engineer|developer|sre|devops|backend|frontend|fullstack|platform|infrastructure|architect|data\s+scientist|ml\s+engineer|software|مهندس|مطور|برمجيات|بنية\s+تحتية)\b/i,
    depthPatterns: Object.freeze([
      /distributed|kubernetes|kafka|concurrency|latency|microservices|p99|redis|الأنظمة\s+الموزعة|الخدمات\s+المصغرة/i,
      /architect|design|system|platform|infrastructure|scalab|reliab|api|معمار|تصميم|نظام|منصة/i,
      /automat|pipeline|ci\/cd|testing|observability|monitoring|security|cloud|أتمتة|اختبار|مراقبة|أمن|سحابة/i,
      /data|database|sql|postgres|analytics|model|algorithm|بيانات|تحليل|خوارزم/i,
      /performance|throughput|uptime|slo|sla|incident|الأداء|استقرار/i
    ]),
    guidance: 'Highlight system constraints, architecture trade-offs, reliability/scale metrics, and ownership.'
  }),
  product: Object.freeze({
    id: 'product',
    label: 'Product Management',
    detectRe: /\b(?:product\s+manager|product\s+lead|head\s+of\s+product|vp\s+product|group\s+pm|product\s+owner|مدير\s+منتج|منتجات)\b/i,
    depthPatterns: Object.freeze([
      /roadmap|prioritiz|backlog|discovery|strategy|vision|خارطة\s+طريق|استراتيجية/i,
      /metric|kpi|okr|retention|activation|conversion|arr|mrr|nps|funnel|مؤشرات|تحويل|احتفاظ/i,
      /experiment|a\/b|user\s+research|customer|voice\s+of|interview|تجارب|أبحاث|عملاء/i,
      /launch|gtm|go-to-market|pricing|monetiz|adoption|إطلاق|تسعير|تبني/i,
      /cross-functional|engineering|design|stakeholder|alignment|فرق\s+متعددة|أصحاب\s+المصلحة/i
    ]),
    guidance: 'Lead with customer problem, prioritization trade-offs, launch scope, and measurable business KPIs.'
  }),
  executive: Object.freeze({
    id: 'executive',
    label: 'Executive & Strategic Leadership',
    detectRe: /\b(?:ceo|cto|cfo|coo|cio|ciso|cpo|vp|vice\s+president|chief|managing\s+director|general\s+manager|director|executive|board|نائب\s+رئيس|رئيس\s+تنفيذي|مدير\s+عام|إدارة\s+عليا|مجلس\s+إدارة)\b/i,
    depthPatterns: Object.freeze([
      /p&l|revenue|ebitda|margin|budget|capital|funding|investor|إيراد|ميزانية|أرباح|تمويل|مستثمر/i,
      /strategy|transformation|turnaround|expansion|m&a|market\s+entry|تحول|توسع|استحواذ|استراتيجية/i,
      /board|governance|executive|c-suite|steering|compliance|حوكمة|مجلس|لجنة|امتثال/i,
      /organization|org\s+design|headcount|talent|culture|hiring|تنظيم|قيادة\s+فريق|كوادر/i,
      /partnership|enterprise|commercial|portfolio|giga|vision\s+2030|شراكات|محفظة|رؤية\s+2030/i
    ]),
    guidance: 'Emphasize mandate, P&L/headcount/geography scope, strategic decisions, governance, and board outcomes.'
  }),
  finance: Object.freeze({
    id: 'finance',
    label: 'Finance, FP&A & Accounting',
    detectRe: /\b(?:finance|fp&a|controller|cfo|accounting|audit|treasury|investment|valuation|financial\s+analyst|tax|مالية|محاسبة|تدقيق|خزينة|استثمار)\b/i,
    depthPatterns: Object.freeze([
      /fp&a|forecast|budget|variance|modeling|dcf|valuation|موازنة|توقعات|نمذجة|تقييم/i,
      /ifrs|gaap|audit|sox|compliance|reconciliation|close|معايير|تدقيق|مطابقة|امتثال/i,
      /ebitda|cash\s+flow|working\s+capital|margin|cost|roi|irr|تدفق\s+نقدي|ربحية|تكاليف/i,
      /erp|sap|oracle|netsuite|excel|power\s+bi|tableau|أنظمة\s+مالية/i,
      /board|investor|treasury|debt|equity|tax|خزينة|ضرائب|تمويل|مستثمرين/i
    ]),
    guidance: 'Lead with financial scope (revenue/budget/portfolio), reporting accuracy, cycle reductions, and controls.'
  }),
  operations: Object.freeze({
    id: 'operations',
    label: 'Operations, Supply Chain & PMO',
    detectRe: /\b(?:operations|supply\s+chain|logistics|procurement|pmo|program\s+manager|project\s+manager|lean|six\s+sigma|cx|عمليات|سلاسل\s+إمداد|لوجستية|مشتريات|إدارة\s+مشاريع|برامج)\b/i,
    depthPatterns: Object.freeze([
      /supply\s+chain|procurement|vendor|logistics|inventory|warehouse|سلاسل|مشتريات|موردين|مخزون/i,
      /lean|six\s+sigma|kaizen|process|workflow|automation|sop|تحسين\s+العمليات|إجراءات|جودة/i,
      /pmo|program|portfolio|milestone|schedule|risk|governance|مكتب\s+إدارة\s+مشاريع|مخاطر|جدول/i,
      /sla|otif|throughput|utilization|cost|cycle\s+time|efficiency|كفاءة|زمن\s+دورة|تكاليف/i,
      /stakeholder|contractor|epc|erp|sap|cross-functional|مقاولين|أصحاب\s+المصلحة/i
    ]),
    guidance: 'Focus on throughput, cost/cycle-time savings, vendor/program governance, and SLA reliability.'
  }),
  healthcare: Object.freeze({
    id: 'healthcare',
    label: 'Healthcare & Clinical',
    detectRe: /\b(?:clinical|physician|doctor|nurse|hospital|healthcare|pharmac|medical|patient|biomedical|طبي|سريري|تمريض|مستشفى|صحي|صيدل)\b/i,
    depthPatterns: Object.freeze([
      /patient|clinical|care|triage|outcomes|safety|protocol|مريض|رعاية|سلامة|سريري/i,
      /jci|cbahi|hipaa|accreditation|compliance|quality|audit|اعتماد|جودة|امتثال/i,
      /ehr|emr|epic|cerner|hl7|fhir|registry|سجلات\s+طبية|نظام\s+صحي/i,
      /research|trial|publication|grant|diagnosis|therapy|بحث|تجارب|منشور|علاج/i,
      /department|ward|unit|staff|supervis|training|قسم|إشراف|تدريب/i
    ]),
    guidance: 'Prioritize licenses/accreditation, patient outcomes, clinical safety compliance, and case volume.'
  }),
  'public-sector': Object.freeze({
    id: 'public-sector',
    label: 'Public Sector & Mega-Programs',
    detectRe: /\b(?:ministry|government|public\s+sector|policy|regulation|giga[- ]?project|vision\s+2030|authority|program\s+director|قطاع\s+عام|حكومي|وزارة|هيئة|سياسات|تنظيم|رؤية\s+2030)\b/i,
    depthPatterns: Object.freeze([
      /policy|regulation|framework|governance|mandate|charter|سياسات|حوكمة|تشريع|إطار/i,
      /vision\s+2030|giga|transformation|national|program|portfolio|رؤية\s+2030|تحول|وطني|برنامج/i,
      /stakeholder|inter-?ministerial|committee|council|partnership|لجان|شراكات|وزارات/i,
      /budget|procurement|tender|rfp|localization|saudization|منافسات|مشتريات|توطين/i,
      /kpi|delivery|milestone|assurance|audit|risk|مؤشرات|إنجاز|مخاطر|ضمان/i
    ]),
    guidance: 'Detail mandate alignment, inter-entity governance, regulatory deliverables, and program scale.'
  }),
  general: Object.freeze({
    id: 'general',
    label: 'General Professional',
    detectRe: /./,
    depthPatterns: Object.freeze([
      /strategy|plan|design|develop|framework|method|استراتيجية|تصميم|تطوير|منهجية/i,
      /process|workflow|operations|quality|compliance|governance|عمليات|جودة|حوكمة|امتثال/i,
      /data|analysis|report|insight|research|metric|بيانات|تحليل|تقارير|مؤشرات/i,
      /client|customer|stakeholder|partner|cross-functional|عملاء|شركاء|أصحاب\s+المصلحة/i,
      /project|program|initiative|delivery|launch|مشروع|برنامج|مبادرة|إطلاق/i
    ]),
    guidance: 'Lead with concrete action, scope, stakeholder context, and verified outcomes.'
  })
});

function detectRoleFamily(jdText = '', title = '') {
  const combined = `${title || ''}\n${jdText || ''}`;
  // Check specific non-generic families first (product/finance/healthcare/public-sector/operations/engineering/executive)
  const ordered = ['healthcare', 'finance', 'product', 'public-sector', 'operations', 'engineering', 'executive'];
  for (const key of ordered) {
    if (ROLE_PLAYBOOKS[key].detectRe.test(title || '')) return ROLE_PLAYBOOKS[key];
  }
  for (const key of ordered) {
    if (ROLE_PLAYBOOKS[key].detectRe.test(combined)) return ROLE_PLAYBOOKS[key];
  }
  return ROLE_PLAYBOOKS.general;
}

const MUST_HAVE_LINE_RE = /\b(?:must[- ]?have|required|requirements|mandatory|minimum\s+qualifications|essential|متطلبات|يشترط|إلزامي)\b/i;
const PREFERRED_LINE_RE = /\b(?:preferred|nice[- ]?to[- ]?have|bonus|plus|desired|optional|يفضل|ميزة\s+إضافية)\b/i;

const NOT_REQUIRED_SRC = "(?:(?:not|isn['’]t|aren['’]t)\\s+(?:(?:strictly|necessarily|absolutely|always)\\s+)?(?:required|mandatory|essential|necessary|needed))";
const WAIVED_RE = new RegExp(`\\b${NOT_REQUIRED_SRC}\\b|^no\\s.*\\b(?:required|needed|necessary)\\b`, 'i');
const BARE_WAIVER_RE = new RegExp(`^(?:(?:preferred|optional|desired|nice[- ]to[- ]have|a\\s+plus|but|and|though)[,;]?\\s+)*${NOT_REQUIRED_SRC}\\W*$`, 'i');
const STANCE_RE = /\b(?:must|required|mandatory|essential|necessary|needed|preferred|desired|optional|bonus|plus|nice[- ]to[- ]have|\d+\+?\s*(?:years?|yrs?))\b/i;
const CONTRAST_SRC = '(?:but|while|whereas|although|though|however|yet)';
const CLAUSE_BREAK_RE = new RegExp(`(\\s*;\\s*|\\s*,\\s+(?:(?:${CONTRAST_SRC}|and|or)\\s+)?|\\.\\s+|\\s+[-–—/]\\s+|\\s+(?:${CONTRAST_SRC}|and|or)\\s+)`, 'i');

/**
 * Removes only the clauses that waive a requirement ("Rust not required") and keeps the
 * genuine requirements that share the bullet. "Rust and Go not required" waives both.
 */
function dropWaivedClauses(line) {
  const isOpenStance = text => STANCE_RE.test(text) && !/\b(?:required|mandatory|essential|necessary|needed|preferred|desired|optional|bonus|plus|nice[- ]to[- ]have)\W*$/i.test(text);
  const inlined = line.replace(/\s*\(([^)]*)\)/g, (whole, inner) => (
    BARE_WAIVER_RE.test(inner.trim()) ? ` ${inner}` : (WAIVED_RE.test(inner.trim()) ? '' : whole)
  ));
  const parts = inlined.split(CLAUSE_BREAK_RE);
  const clauses = [{ sep: '', text: parts[0], open: isOpenStance(parts[0]) }];
  for (let i = 1; i < parts.length; i += 2) {
    const sep = parts[i];
    const text = parts[i + 1] || '';
    const prev = clauses[clauses.length - 1];
    const hasStance = prev.open || STANCE_RE.test(prev.text);
    const byWord = /\b(?:and|or)\b|\//i.test(sep);
    // Short comma items ("Rust, Go, and Scala not required") are one list; a longer clause, or a list already closed by "and", stands alone.
    const joinsList = !new RegExp(CONTRAST_SRC, 'i').test(sep)
      && (byWord || (/,/.test(sep) && !/\b(?:and|or)\b/i.test(prev.text) && prev.text.trim().split(/[,\s]+/).length <= 2 * prev.text.trim().split(',').length));
    if (!hasStance && prev.text.trim() && (joinsList || BARE_WAIVER_RE.test(text.trim()))) prev.text += sep + text;
    // "Must have Python and SQL": the opening stance also covers the items listed after it.
    else clauses.push({ sep, text, open: isOpenStance(text) || (byWord && joinsList && prev.open) });
  }
  if (!clauses.some(c => WAIVED_RE.test(c.text.trim()))) return inlined;
  return clauses
    .map((c, i) => ({ ...c, afterKept: i > 0 && !WAIVED_RE.test(clauses[i - 1].text.trim()) }))
    .filter(c => !WAIVED_RE.test(c.text.trim()))
    .map((c, i) => (i === 0 ? '' : (c.afterKept ? c.sep : '; ')) + c.text.trim())
    .join('')
    .replace(/^[\s,;:.-]+|[\s,;:-]+$/g, '');
}

function extractRequirementItems(jdText = '') {
  const lines = String(jdText || '').replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
  let mode = 'must';
  const items = [];
  let idx = 1;

  for (const line of lines) {
    const isBullet = /^(?:[-*•▪●◦‣]|\d+[.)])\s+/.test(line);
    const words = line.split(/\s+/).filter(Boolean).length;
    const strippedHeader = line.replace(/^#+\s*/, '').replace(/:$/, '').trim();
    const isBareHeader = !isBullet
      && line.length < 55
      && words <= 4
      && !/:\s*\S/.test(line)
      && !/[.,;]\s*\S/.test(line)
      && /^(?:must[- ]?have|required|requirements|minimum\s+(?:qualifications|requirements)|mandatory|essential|preferred|nice[- ]?to[- ]?have|bonus|desired|optional|qualifications|skills|متطلبات|المتطلبات|يفضل)(?:\s+(?:skills|qualifications|experience|requirements))?$/i.test(strippedHeader);
    if (isBareHeader && PREFERRED_LINE_RE.test(strippedHeader)) {
      mode = 'preferred';
      continue;
    }
    if (isBareHeader && MUST_HAVE_LINE_RE.test(strippedHeader)) {
      mode = 'must';
      continue;
    }
    const clean = line.replace(/^[-*•▪●◦‣\d.)]+\s*/, '').trim();
    if (clean.length < 8) continue;
    const effective = dropWaivedClauses(clean);
    if (effective.length < 8) continue;
    const hasHardMust = /\b(?:must[- ]?have|required|mandatory|essential|يشترط|إلزامي)\b/i.test(effective);
    const priority = hasHardMust ? 'must' : (PREFERRED_LINE_RE.test(effective) ? 'preferred' : mode);
    items.push({
      jdReqId: `REQ-${String(idx++).padStart(2, '0')}`,
      requirement: effective.slice(0, 180),
      priority
    });
    if (items.length >= 20) break;
  }
  return items;
}

function tokenizeSimple(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}+#.]+/u)
      .filter(t => t.length >= 3)
  );
}

/**
 * Maps JD requirements to verified dossier claims (read-only planning step before drafting).
 */
function buildJdEvidenceMatrix(jdText, dossier = {}, options = {}) {
  const { filterVisibleClaims, claimHasConfirmMarker } = require('./dossier');
  const requirements = extractRequirementItems(jdText);
  const claims = filterVisibleClaims(dossier || {}, { allowAsk: options.allowAsk }).visible
    .filter(c => (
      c &&
      c.text &&
      c.pendingConfirmation !== true &&
      (c.status === undefined || String(c.status === null ? '' : c.status).trim().toUpperCase() === 'VERIFIED') &&
      !claimHasConfirmMarker(c)
    ));

  const matrix = requirements.map(req => {
    const reqTokens = tokenizeSimple(req.requirement);
    const matchingClaimIds = [];
    for (const c of claims) {
      const cText = String(c.text || '');
      let hits = 0;
      for (const tok of reqTokens) {
        const tokEsc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tokRe = new RegExp(`(?:^|[^\\p{L}\\p{N}+#])${tokEsc}(?=$|[^\\p{L}\\p{N}+#])`, 'iu');
        if (tokRe.test(cText) || matchesBilingualTerm(cText, tok)) hits++;
      }
      if (hits >= Math.min(2, Math.max(1, reqTokens.size)) || (reqTokens.size <= 5 && hits >= 1) || (reqTokens.size > 0 && hits / reqTokens.size >= 0.30)) {
        matchingClaimIds.push(c.id);
      }
    }
    return {
      ...req,
      claimIds: matchingClaimIds,
      covered: matchingClaimIds.length > 0
    };
  });

  const mustTotal = matrix.filter(m => m.priority === 'must').length;
  const mustCovered = matrix.filter(m => m.priority === 'must' && m.covered).length;
  const prefTotal = matrix.filter(m => m.priority === 'preferred').length;
  const prefCovered = matrix.filter(m => m.priority === 'preferred' && m.covered).length;

  return {
    roleFamily: detectRoleFamily(jdText, options.title || '').id,
    matrix,
    gaps: matrix.filter(m => !m.covered).map(m => ({ jdReqId: m.jdReqId, priority: m.priority, requirement: m.requirement })),
    summary: {
      mustCovered,
      mustTotal,
      preferredCovered: prefCovered,
      preferredTotal: prefTotal
    }
  };
}

module.exports = {
  ROLE_PLAYBOOKS,
  detectRoleFamily,
  extractRequirementItems,
  buildJdEvidenceMatrix
};
