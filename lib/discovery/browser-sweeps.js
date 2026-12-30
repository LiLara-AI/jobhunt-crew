'use strict';

/**
 * JobHunt Crew — Attended Browser Sweeps & Session Diagnostics
 *
 * Implements attended Chrome DevTools MCP sweep helpers for authenticated job boards:
 * LinkedIn, Bayt, GulfTalent, Naukrigulf, and Indeed SA.
 *
 * Strict Attended Protocol:
 * - Read-only navigation and extraction.
 * - Zero automated credential handling or password typing.
 * - Emits clear human instructions upon detecting login walls or expired sessions.
 *
 * @module lib/discovery/browser-sweeps
 */

const { normalizeJobUrl } = require('../guardrails/dedup');
const { loadGlobalBoards } = require('./portal-discovery');

const SUPPORTED_BOARDS = {
  linkedin: {
    id: 'linkedin',
    name: 'LinkedIn Jobs',
    domain: 'www.linkedin.com',
    searchUrlTemplate: 'https://www.linkedin.com/jobs/search/?keywords={query}&location={location}',
    checkUrl: 'https://www.linkedin.com/feed/',
    loggedInSelector: 'nav.global-nav, #global-nav, .global-nav__me',
    loginWallSelector: 'button.sign-in-modal__outlet-btn, input#session_key, form.login__form',
    loginUrl: 'https://www.linkedin.com/login',
    itemSelector: '.jobs-search__results-list li, .job-card-container',
    pacingMs: 2500
  },
  bayt: {
    id: 'bayt',
    name: 'Bayt.com',
    domain: 'www.bayt.com',
    searchUrlTemplate: 'https://www.bayt.com/en/saudi-arabia/jobs/{querySlug}-jobs-in-{citySlug}/',
    checkUrl: 'https://www.bayt.com/en/my-bayt/',
    loggedInSelector: '#myBaytNav, .u-menu, .nav-user',
    loginWallSelector: '#loginForm, a[href*="/en/login/"]',
    loginUrl: 'https://www.bayt.com/en/login/',
    itemSelector: '.has-pointer-d, .js-job-card',
    pacingMs: 2000
  },
  gulftalent: {
    id: 'gulftalent',
    name: 'GulfTalent',
    domain: 'www.gulftalent.com',
    searchUrlTemplate: 'https://www.gulftalent.com/saudi-arabia/jobs?pos_title={query}',
    checkUrl: 'https://www.gulftalent.com/candidates/my-account',
    loggedInSelector: '.candidate-menu, #nav-user-name, a[href*="/candidates/logout"]',
    loginWallSelector: 'form#login-form, a[href*="/candidates/login"]',
    loginUrl: 'https://www.gulftalent.com/candidates/login',
    itemSelector: 'table.table-striped tbody tr, .job-row',
    pacingMs: 2000
  },
  naukrigulf: {
    id: 'naukrigulf',
    name: 'Naukrigulf',
    domain: 'www.naukrigulf.com',
    searchUrlTemplate: 'https://www.naukrigulf.com/{querySlug}-jobs-in-saudi-arabia',
    checkUrl: 'https://www.naukrigulf.com/my-naukrigulf',
    loggedInSelector: '.user-profile-name, .logged-in, #user-logged-in',
    loginWallSelector: '.login-popup, a[href*="/login"]',
    loginUrl: 'https://www.naukrigulf.com/login',
    itemSelector: '.srp-tuple, .job-tuple',
    pacingMs: 2000
  },
  indeed: {
    id: 'indeed',
    name: 'Indeed Saudi Arabia',
    domain: 'sa.indeed.com',
    searchUrlTemplate: 'https://sa.indeed.com/jobs?q={query}&l={location}',
    checkUrl: 'https://sa.indeed.com/',
    loggedInSelector: '#AccountMenu, .gnav-AccountMenu',
    loginWallSelector: 'a[href*="/account/login"]',
    loginUrl: 'https://sa.indeed.com/account/login',
    itemSelector: '.job_seen_beacon, .jobsearch-ResultsList > li',
    pacingMs: 2500
  },
  jadarat: {
    id: 'jadarat',
    name: 'Jadarat',
    domain: 'jadarat.sa',
    searchUrlTemplate: 'https://jadarat.sa/ExploreJobs?JobTab=1&searchKeyword={query}',
    checkUrl: 'https://jadarat.sa/',
    loggedInSelector: '.user-menu, a[href*="/Profile"]',
    loginWallSelector: 'a[href*="/Login"], form.login-form',
    loginUrl: 'https://jadarat.sa/Login',
    itemSelector: '.job-card, .job-listing-item',
    pacingMs: 2500
  },
  taqat: {
    id: 'taqat',
    name: 'Taqat',
    domain: 'www.taqat.sa',
    searchUrlTemplate: 'https://www.taqat.sa/web/guest/search-jobs?keywords={query}',
    checkUrl: 'https://www.taqat.sa/',
    loggedInSelector: '.logged-in-user, a[href*="/logout"]',
    loginWallSelector: 'a[href*="/login"], #login-form',
    loginUrl: 'https://www.taqat.sa/web/guest/login',
    itemSelector: '.job-result, .search-result-item',
    pacingMs: 2500
  },
  wuzzuf: {
    id: 'wuzzuf',
    name: 'Wuzzuf',
    domain: 'wuzzuf.net',
    searchUrlTemplate: 'https://wuzzuf.net/search/jobs/?q={query}&l={location}',
    checkUrl: 'https://wuzzuf.net/me',
    loggedInSelector: '.user-avatar, a[href*="/me"]',
    loginWallSelector: 'a[href*="/login"], form[action*="/login"]',
    loginUrl: 'https://wuzzuf.net/login',
    itemSelector: '.css-1gatmva, article[data-testid="job-card"]',
    pacingMs: 2000
  },
  glassdoor: {
    id: 'glassdoor',
    name: 'Glassdoor',
    domain: 'www.glassdoor.com',
    searchUrlTemplate: 'https://www.glassdoor.com/Job/jobs.htm?sc.keyword={query}&locT=C&locKeyword={location}',
    checkUrl: 'https://www.glassdoor.com/member/home/index.htm',
    loggedInSelector: '[data-test="user-navigation"], .userMenu',
    loginWallSelector: 'a[href*="/member/login"], #LoginModal',
    loginUrl: 'https://www.glassdoor.com/member/login.htm',
    itemSelector: '.JobsList_jobListItem__wjTHv, li[data-test="jobListing"]',
    pacingMs: 2500
  },
  tanqeeb: {
    id: 'tanqeeb',
    name: 'Tanqeeb',
    domain: 'sa.tanqeeb.com',
    searchUrlTemplate: 'https://sa.tanqeeb.com/jobs/search?q={query}&l={location}',
    checkUrl: 'https://sa.tanqeeb.com/',
    loggedInSelector: '.user-profile, a[href*="/logout"]',
    loginWallSelector: 'a[href*="/login"], form#loginForm',
    loginUrl: 'https://sa.tanqeeb.com/login',
    itemSelector: '.job-item, .search-job-card',
    pacingMs: 2000
  }
};

class BrowserSweeps {
  static getTargetBoards() {
    return Object.keys(SUPPORTED_BOARDS);
  }

  /** Returns localized board definitions for an ISO-2 country code from `global-boards.json`. */
  static getCountryBoards(countryCode) {
    const data = loadGlobalBoards();
    const code = String(countryCode || '').trim().toUpperCase();
    const entry = data && data.countries ? data.countries[code] : null;
    if (!entry) return null;
    return {
      ...entry,
      boards: Array.isArray(entry.boards) ? entry.boards.map(b => ({ ...b })) : []
    };
  }

  /** Lists all supported ISO-2 country codes in `global-boards.json`. */
  static getSupportedCountries() {
    const data = loadGlobalBoards();
    return Object.keys((data && data.countries) || {});
  }

  /** Returns configured public remote job APIs from `global-boards.json`. */
  static getPublicApis() {
    const data = loadGlobalBoards();
    return data && data.globalRemote && Array.isArray(data.globalRemote.publicApis)
      ? data.globalRemote.publicApis.map(a => ({ ...a }))
      : [];
  }

  /** Builds a localized search query using EN/AR/DE/FR/ES templates from `global-boards.json`. */
  static buildLocalizedQuery(role, options = {}) {
    const data = loadGlobalBoards();
    const templates = (data && data.queryTemplates) || {};
    const lang = String(options.lang || 'en').toLowerCase();
    const pack = templates[lang] || templates.en || { citySearch: '{role} {city}', countrySearch: '{role} {country}', remote: '{role} remote', hybrid: '{role} hybrid {city}' };
    const mode = String(options.mode || (options.city ? 'citySearch' : (options.country ? 'countrySearch' : 'remote')));
    const tpl = pack[mode] || pack.citySearch || '{role}';
    return tpl
      .replace('{role}', String(role || '').trim())
      .replace('{city}', String(options.city || '').trim())
      .replace('{country}', String(options.country || '').trim())
      .replace(/\s+/g, ' ')
      .trim();
  }

  static getBoardSpec(boardKey) {
    const key = boardKey === 'indeed_sa' ? 'indeed' : boardKey;
    const b = SUPPORTED_BOARDS[key];
    if (b) {
      return {
        ...b,
        checkSessionSelectors: {
          loggedIn: b.loggedInSelector,
          loginWall: b.loginWallSelector
        }
      };
    }
    // Fall back to localized country boards merged from global-boards.json
    const data = loadGlobalBoards();
    for (const country of Object.values((data && data.countries) || {})) {
      const hit = (country.boards || []).find(item => item.id === key);
      if (hit) {
        return {
          ...hit,
          country: country.iso2,
          checkUrl: `https://${hit.domain}/`,
          loginUrl: `https://${hit.domain}/login`,
          pacingMs: 2500,
          checkSessionSelectors: {
            loggedIn: '.account-menu, [data-testid="user-menu"], a[href*="/logout"]',
            loginWall: 'form[action*="login"], a[href*="/login"]'
          }
        };
      }
    }
    return null;
  }

  /**
   * Generates formatted human guidance prompt when an authentication wall is encountered.
   */
  static generateAttendedGuidance(boardKey) {
    const config = SUPPORTED_BOARDS[boardKey] || {
      name: boardKey,
      loginUrl: `https://${boardKey}.com/login`,
      id: boardKey
    };

    return [
      '======================================================================',
      `ATTENDED BROWSER ACTION REQUIRED: ${config.name.toUpperCase()}`,
      '======================================================================',
      `Board   : ${config.name}`,
      'Status  : Authentication session required or expired.',
      'Security: Zero automated password typing. Human session required.',
      'Action  :',
      '  1. Open Google Chrome (with Chrome DevTools extension enabled).',
      `  2. Navigate to: ${config.loginUrl}`,
      '  3. Log in to your personal account (and complete 2FA if prompted).',
      '  4. Once signed in, rerun the discovery sweep:',
      `     node bin/crew.js discover sweep --channel ${config.id}`,
      '======================================================================'
    ].join('\n');
  }

  /**
   * Evaluates browser session status from HTML or DOM probe result.
   *
   * @param {string} boardKey - 'linkedin' | 'bayt' | 'gulftalent' | 'naukrigulf' | 'indeed'
   * @param {object} probeResult - { html, loggedInFound, loginWallFound }
   * @returns {object} { authenticated: boolean, needsLogin: boolean, guidance: string|null }
   */
  static evaluateSessionHealth(boardKey, probeResult = {}) {
    const config = SUPPORTED_BOARDS[boardKey];
    if (!config) {
      return { authenticated: true, needsLogin: false, guidance: null };
    }

    const html = String(probeResult.html || '');
    let isLoggedIn = probeResult.loggedInFound === true;
    let isLoginWall = probeResult.loginWallFound === true;

    if (!probeResult.loggedInFound && html) {
      if (boardKey === 'linkedin') {
        isLoggedIn = /global-nav__me|feed-identity-module/i.test(html);
        isLoginWall = /sign-in-modal|session_key|login__form/i.test(html);
      } else if (boardKey === 'bayt') {
        isLoggedIn = /myBaytNav|nav-user|u-menu/i.test(html);
        isLoginWall = /loginForm|login-box/i.test(html);
      } else if (boardKey === 'gulftalent') {
        isLoggedIn = /candidate-menu|nav-user-name|logout/i.test(html);
        isLoginWall = /login-form|login-box/i.test(html);
      } else if (boardKey === 'naukrigulf') {
        isLoggedIn = /user-profile-name|user-logged-in/i.test(html);
        isLoginWall = /login-popup|ng-login/i.test(html);
      } else if (boardKey === 'indeed') {
        isLoggedIn = /gnav-AccountMenu|AccountMenu/i.test(html);
        isLoginWall = /account\/login/i.test(html);
      } else {
        isLoggedIn = /logout|user-profile|user-avatar|user-menu|userMenu/i.test(html);
        isLoginWall = /(?:href|action)="[^"]*\/login|loginForm|login-form|LoginModal/i.test(html);
      }
    }

    const authenticated = isLoggedIn && !isLoginWall;
    return {
      authenticated,
      needsLogin: !authenticated,
      guidance: !authenticated ? BrowserSweeps.generateAttendedGuidance(boardKey) : null
    };
  }

  /**
   * Builds search URL for target board, query, and location.
   */
  static buildSearchUrl(boardKey, query, location = 'Riyadh, Saudi Arabia') {
    const config = SUPPORTED_BOARDS[boardKey];
    if (!config) return null;

    const encQuery = encodeURIComponent(query);
    const encLoc = encodeURIComponent(location);

    // Bayt and Naukrigulf use hyphenated path slugs; percent-encoded spaces 404.
    const slug = v => String(v).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');

    return config.searchUrlTemplate
      .replace('{querySlug}', slug(query))
      .replace('{citySlug}', slug(String(location).split(',')[0]))
      .replace('{query}', encQuery)
      .replace('{location}', encLoc);
  }

  /**
   * Normalizes raw items extracted from browser DOM into standard schema candidates.
   */
  static normalizeBrowserListing(rawListing, boardKey) {
    const title = String(rawListing.title || '').trim();
    const company = String(rawListing.company || '').trim();
    const location = String(rawListing.location || '').trim();
    const rawUrl = rawListing.url || '';
    const cleanUrl = normalizeJobUrl(rawUrl);

    return {
      title,
      company,
      location,
      url: cleanUrl,
      rawUrl,
      source: boardKey,
      channel: boardKey,
      remoteStatus: /remote/i.test(location + ' ' + title) ? 'remote' : (/hybrid/i.test(location + ' ' + title) ? 'hybrid' : (location ? 'onsite' : 'unknown'))
    };
  }
}

module.exports = {
  BrowserSweeps,
  SUPPORTED_BOARDS
};
