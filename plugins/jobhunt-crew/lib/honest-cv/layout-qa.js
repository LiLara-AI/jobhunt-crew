'use strict';

/**
 * JobHunt Crew — Automated Visual & Layout QA Gate (Turbo Playwright + PDF.js)
 *
 * Inspects rendered HTML + PDF output for:
 *  - Zero external network requests during print
 *  - Bundled OFL font load verification (`document.fonts.ready`)
 *  - Horizontal overflow & role title/date bounding-box collisions
 *  - Orphan headings / role headers separated from following bullets
 *  - Margin clipping & trailing-page fill ratio (<30% triggers bounded auto-fit)
 *  - Optional PNG previews saved to `outDir`
 *
 * When Turbo (`playwright-core` / `pdfjs-dist`) is absent, returns
 * `{ available: false, status: 'unavailable' }` — never a false pass.
 *
 * @module lib/honest-cv/layout-qa
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const { loadTurboModule } = require('../turbo/loader');
const { findBrowserExecutable } = require('./doc-generator');
const { extractPdfWithPdfjs } = require('./ats-audit');
const { TRAILING_PAGE_MIN_FILL } = require('./page-length-policy');

// Bounded auto-fit steps strictly respecting readability floors (>=9.5pt EN / 10.5pt AR, >=1.32/1.55 LH, >=14mm margin)
const AUTO_FIT_STEPS = Object.freeze([
  { id: 'default', marginMm: null, lineHeightScale: 1.0, spaceScale: 1.0 },
  { id: 'compact-1', marginMm: 14, lineHeightScale: 0.94, spaceScale: 0.85 },
  { id: 'compact-2', marginMm: 14, lineHeightScale: 0.90, spaceScale: 0.72 }
]);

function injectAutoFitVars(html, step, isRtl = false) {
  if (!step || step.id === 'default') return html;
  const minLh = isRtl ? 1.55 : 1.32;
  const baseLh = isRtl ? 1.62 : 1.42;
  const targetLh = Math.max(minLh, Number((baseLh * step.lineHeightScale).toFixed(2)));
  const override = `<style id="jhc-autofit">@page{margin:${Math.max(14, step.marginMm || 14)}mm !important} body{line-height:${targetLh} !important} h2{margin-top:${Math.round(14 * step.spaceScale)}px !important;margin-bottom:${Math.round(6 * step.spaceScale)}px !important} li{margin-bottom:${Math.max(1, Math.round(3 * step.spaceScale))}px !important}</style>`;
  return html.includes('</head>') ? html.replace('</head>', `${override}</head>`) : `${override}${html}`;
}

function detectPdfLayoutDefects(pages, expectedHeadings = [], roleTitles = []) {
  const issues = [];
  if (!Array.isArray(pages) || pages.length === 0) return issues;
  const headingNorms = expectedHeadings
    .map(h => String(h || '').toLowerCase().trim())
    .filter(h => h.length >= 3);
  const roleNorms = roleTitles
    .map(r => String(r || '').toLowerCase().trim())
    .filter(r => r.length >= 3);

  for (const page of pages) {
    const marginPts = 28; // ~10mm absolute hard edge guard
    if (page.bounds) {
      if (page.bounds.minX < marginPts - 4 || page.bounds.maxX > page.width - marginPts + 4) {
        issues.push({ code: 'MARGIN_OVERFLOW', page: page.pageNumber, message: `Text exceeds horizontal safe margins on page ${page.pageNumber}.` });
      }
      if (page.bounds.minY < marginPts - 4 || page.bounds.maxY > page.height - marginPts + 4) {
        issues.push({ code: 'MARGIN_CLIPPING', page: page.pageNumber, message: `Text exceeds vertical safe margins on page ${page.pageNumber}.` });
      }
    }

    // Orphan heading or split role header stranded at bottom of a non-final page
    if (page.pageNumber < pages.length && page.lines && page.lines.length > 0) {
      const lastLine = page.lines[page.lines.length - 1].text.toLowerCase().trim();
      if (headingNorms.some(h => lastLine === h || lastLine.startsWith(h))) {
        issues.push({ code: 'ORPHAN_HEADING', page: page.pageNumber, message: `Heading "${page.lines[page.lines.length - 1].text}" stranded at bottom of page ${page.pageNumber}.` });
      } else if (roleNorms.some(r => lastLine.includes(r))) {
        issues.push({ code: 'ROLE_HEADER_SPLIT', page: page.pageNumber, message: `Role header "${page.lines[page.lines.length - 1].text}" split from bullets at bottom of page ${page.pageNumber}.` });
      }
    }
  }
  return issues;
}

/**
 * Pure geometry evaluator (usable standalone in unit tests without launching a browser).
 */
function evaluateLayoutMetrics(metrics = {}) {
  const issues = [];
  const warnings = [];
  if (metrics.externalRequests > 0) {
    issues.push({ code: 'EXTERNAL_NETWORK_REQUEST', count: metrics.externalRequests, message: `Blocked ${metrics.externalRequests} external request(s) during rendering.` });
  }
  if (metrics.horizontalOverflow) {
    issues.push({ code: 'HORIZONTAL_OVERFLOW', message: 'DOM scrollWidth exceeds clientWidth.' });
  }
  if (metrics.dateCollisions > 0) {
    issues.push({ code: 'DATE_COLLISION', count: metrics.dateCollisions, message: `${metrics.dateCollisions} role title/date bounding-box collision(s) detected.` });
  }
  if (Array.isArray(metrics.expectedFonts) && metrics.expectedFonts.length > 0) {
    const loadedSet = new Set((metrics.loadedFonts || []).map(f => String(f).replace(/["']/g, '').toLowerCase().trim()));
    const anyLoaded = metrics.expectedFonts.some(f => loadedSet.has(String(f).replace(/["']/g, '').toLowerCase().trim()));
    if (!anyLoaded) {
      issues.push({ code: 'FONT_NOT_LOADED', expected: metrics.expectedFonts, loaded: metrics.loadedFonts || [], message: `Expected bundled font(s) [${metrics.expectedFonts.join(', ')}] did not load.` });
    }
  }
  if (metrics.requirePdfGeometry === true && metrics.pdfExtraction !== 'pdfjs') {
    issues.push({ code: 'PDF_GEOMETRY_UNAVAILABLE', message: 'PDF.js geometry extraction is unavailable; cannot certify layout.' });
  }
  if (Array.isArray(metrics.pdfIssues)) {
    issues.push(...metrics.pdfIssues);
  }
  if (metrics.pageCount > 1 && typeof metrics.lastPageFill === 'number' && metrics.lastPageFill < TRAILING_PAGE_MIN_FILL) {
    warnings.push({
      code: 'SPARSE_TRAILING_PAGE',
      pageCount: metrics.pageCount,
      lastPageFill: metrics.lastPageFill,
      threshold: TRAILING_PAGE_MIN_FILL,
      message: `Trailing page fill is ${Math.round(metrics.lastPageFill * 100)}% (< ${Math.round(TRAILING_PAGE_MIN_FILL * 100)}%).`
    });
  }
  return {
    passed: issues.length === 0,
    issues,
    warnings
  };
}

/**
 * Executes headless Chromium visual QA + PDF.js geometry inspection.
 */
async function runVisualLayoutQa(html, options = {}) {
  const turboDirOpt = options.dir || options.turboDir;
  const turboOpts = turboDirOpt ? { ...options, dir: turboDirOpt, turboDir: turboDirOpt } : options;
  const pwLoaded = loadTurboModule('playwright-core', turboOpts);
  if (!pwLoaded.available || !pwLoaded.mod || !pwLoaded.mod.chromium) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'turbo_playwright_missing',
      hint: 'Run "crew turbo install --profile render" to enable Playwright visual QA.'
    };
  }

  const exePath = options.executablePath || findBrowserExecutable(options);
  const launchOpts = {
    headless: true,
    ...(exePath ? { executablePath: exePath } : {})
  };
  if (process.env.CREW_CHROME_NO_SANDBOX === '1') {
    launchOpts.args = ['--no-sandbox'];
  }

  const isRtl = Boolean(options.rtl || options.language === 'ar' || /dir=["']rtl["']/i.test(String(html)));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-layout-qa-'));
  let browser = null;

  try {
    browser = await pwLoaded.mod.chromium.launch(launchOpts);
    const context = await browser.newContext({ viewport: { width: 794, height: 1123 } });
    let externalRequests = 0;

    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('file://') || url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:')) {
        route.continue();
      } else {
        externalRequests++;
        route.abort('blockedbyclient');
      }
    });

    const page = await context.newPage();
    let bestResult = null;

    for (const step of (options.autoFit === false ? [AUTO_FIT_STEPS[0]] : AUTO_FIT_STEPS)) {
      const htmlPath = path.join(tmpDir, `cv-${step.id}.html`);
      const variantHtml = injectAutoFitVars(String(html || ''), step, isRtl);
      fs.writeFileSync(htmlPath, variantHtml, 'utf8');
      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
      const fontInfo = await page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        const loaded = [...(document.fonts || [])].filter(f => f.status === 'loaded').map(f => f.family);
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        let collisions = 0;
        for (const row of document.querySelectorAll('.role-row')) {
          const title = row.querySelector('.role-title');
          const dt = row.querySelector('.role-date');
          if (title && dt) {
            const tr = title.getBoundingClientRect();
            const dr = dt.getBoundingClientRect();
            const overlapX = tr.right > dr.left + 1 && tr.left < dr.right - 1;
            const overlapY = tr.bottom > dr.top + 1 && tr.top < dr.bottom - 1;
            if (overlapX && overlapY) collisions++;
          }
        }
        return { loadedFonts: [...new Set(loaded)], horizontalOverflow: overflow, dateCollisions: collisions };
      });

      const pdfBuffer = await page.pdf({ preferCSSPageSize: true, printBackground: true });
      const pdfjs = await extractPdfWithPdfjs(pdfBuffer, turboOpts);
      const pdfIssues = pdfjs ? detectPdfLayoutDefects(pdfjs.pages, options.headings || [], options.roleTitles || []) : [];
      const pageCount = pdfjs ? pdfjs.pageCount : null;
      const lastPageFill = pdfjs ? pdfjs.lastPageFill : null;
      const pdfExtraction = pdfjs ? pdfjs.extraction : 'unavailable';

      const evalRes = evaluateLayoutMetrics({
        externalRequests,
        horizontalOverflow: fontInfo.horizontalOverflow,
        dateCollisions: fontInfo.dateCollisions,
        loadedFonts: fontInfo.loadedFonts,
        expectedFonts: options.expectedFonts || [],
        requirePdfGeometry: options.requirePdfGeometry !== false,
        pdfExtraction,
        pdfIssues,
        pageCount,
        lastPageFill
      });

      const candidate = {
        available: true,
        status: evalRes.passed ? 'pass' : 'fail',
        passed: evalRes.passed,
        autoFitStep: step.id,
        loadedFonts: fontInfo.loadedFonts,
        externalRequests,
        horizontalOverflow: fontInfo.horizontalOverflow,
        dateCollisions: fontInfo.dateCollisions,
        pageCount,
        lastPageFill,
        pdfExtraction,
        issues: evalRes.issues,
        warnings: evalRes.warnings,
        pdfBuffer,
        previewPaths: []
      };

      // Pick the BEST candidate (fewest issues, then fewest warnings, then highest trailing fill)
      if (!bestResult) {
        bestResult = candidate;
      } else {
        const betterIssues = candidate.issues.length < bestResult.issues.length;
        const sameIssues = candidate.issues.length === bestResult.issues.length;
        const betterWarnings = candidate.warnings.length < bestResult.warnings.length;
        const sameWarnings = candidate.warnings.length === bestResult.warnings.length;
        const betterFill = (candidate.lastPageFill || 0) > (bestResult.lastPageFill || 0);
        if (betterIssues || (sameIssues && (betterWarnings || (sameWarnings && betterFill)))) {
          bestResult = candidate;
        }
      }

      // Stop if already balanced or single-page
      if (!pageCount || pageCount <= 1 || (typeof lastPageFill === 'number' && lastPageFill >= TRAILING_PAGE_MIN_FILL)) {
        break;
      }
    }

    if (bestResult && options.outDir) {
      fs.mkdirSync(options.outDir, { recursive: true });
      const pngPath = path.join(options.outDir, options.previewName || 'cv-preview-p1.png');
      await page.screenshot({ path: pngPath, fullPage: true });
      bestResult.previewPaths.push(pngPath);
    }

    return bestResult;
  } finally {
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = {
  AUTO_FIT_STEPS,
  injectAutoFitVars,
  detectPdfLayoutDefects,
  evaluateLayoutMetrics,
  runVisualLayoutQa
};
