'use strict';

/**
 * JobHunt Crew — Board pages
 *
 * The big boards refuse programs but open in a person's own browser. This module gives the exact
 * search links for each board, a small script that hands back the cards a page already shows, and a
 * reader that turns a page (that script's answer, text, accessibility tree, HTML or embedded data)
 * into rows for importJobs(). It never makes a request itself.
 *
 * @module lib/discovery/board-pages
 */

const { stripTagsLinear, decodeHtmlEntities } = require('./ats/public-feeds');
const { extractJsonLdJobPostings } = require('./portal-discovery');
const { normalizeJobUrl } = require('../guardrails/dedup');
const { fold, resolvePlace, countryName, countryCode, cityNames } = require('./places');
const { mainTitles, boardTitles, englishTitle, wantedWords, tokensOf, levelOf } = require('./titles');

const ARABIC = /[\u0621-\u064a]/;
const enc = encodeURIComponent;
const list = v => (Array.isArray(v) ? v : v ? [v] : []);
const slug = s => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
const digits = s => String(s).replace(/[\u0660-\u0669]/g, d => d.charCodeAt(0) - 0x660).replace(/[\u06f0-\u06f9]/g, d => d.charCodeAt(0) - 0x6f0);

// ---------------------------------------------------------------------------
// Boards
// ---------------------------------------------------------------------------

const GULF = ['SA', 'AE', 'QA', 'KW', 'BH', 'OM'];
const COUNTRY_SLUG = { AE: 'uae' };
const countrySlug = cc => COUNTRY_SLUG[cc] || slug(countryName(cc));
// Boards with Arabic addresses want the usual spelling; the place list keeps simplified forms.
const ARABIC_CITY = { Riyadh: 'الرياض', Jeddah: 'جدة', Dammam: 'الدمام', Khobar: 'الخبر', 'Al Khobar': 'الخبر', Mecca: 'مكة', Medina: 'المدينة المنورة', Cairo: 'القاهرة', Giza: 'الجيزة', Alexandria: 'الإسكندرية' };
const arabicCity = (city, cc) => ARABIC_CITY[city] || cityNames(city, cc).find(n => /^[\u0621-\u064a ]+$/.test(n)) || '';

const GULFTALENT_COUNTRY = { AE: '10111111000000', SA: '10111112000000', KW: '10111113000000', QA: '10111114000000', BH: '10111115000000', OM: '10111116000000', EG: '10229362000000', JO: '10229117000000', IQ: '10229120000000', LB: '10229411000000' };
const GULFTALENT_CITY = { Dubai: '10111111000111', 'Abu Dhabi': '10111111000112', Sharjah: '10111111000113', Riyadh: '10111112000121', Jeddah: '10111112000122', Dammam: '10111112000123', Khobar: '10111112000124', 'Al Khobar': '10111112000124', Jubail: '10111112000125', Mecca: '10111112000127', 'Kuwait City': '10111113000131', Manama: '10111115000141', Doha: '10111114000151', Muscat: '10111116000162', Cairo: '10229362000231', Amman: '10229117000171', Beirut: '10229411000221', Baghdad: '10229120000213' };
const TANQEEB_COUNTRY = { SA: 'saudi', AE: 'uae', EG: 'egypt', QA: 'qatar', KW: 'kuwait', BH: 'bahrain', OM: 'oman', JO: 'jordan', LB: 'lebanon', IQ: 'iraq', MA: 'morocco', DZ: 'algerie', TN: 'tunisia', LY: 'libya', YE: 'yemen', SD: 'sudan', PS: 'palestine', SY: 'syria' };
const TANQEEB_CITY = { Riyadh: 6, Jeddah: 5, Mecca: 18, Medina: 19, Dammam: 25, Jubail: 32, Khobar: 93, 'Al Khobar': 93, Dhahran: 30, Cairo: 1, Alexandria: 2, Giza: 4 };
const INDEED = ['AE', 'AR', 'AT', 'AU', 'BE', 'BH', 'BR', 'CA', 'CH', 'CL', 'CO', 'CR', 'CZ', 'DE', 'DK', 'EC', 'EG', 'ES', 'FI', 'FR', 'GB', 'GR', 'HK', 'HU', 'ID', 'IE', 'IL', 'IN', 'IT', 'JP', 'KR', 'KW', 'LU', 'MA', 'MX', 'MY', 'NG', 'NL', 'NO', 'NZ', 'OM', 'PA', 'PE', 'PH', 'PK', 'PL', 'PT', 'QA', 'RO', 'SA', 'SE', 'SG', 'TH', 'TR', 'TW', 'UA', 'US', 'UY', 'VN', 'ZA'];
const indeedHost = cc => ({ US: 'www', GB: 'uk' }[cc] || cc.toLowerCase());

const setParam = name => (u, n) => u.searchParams.set(name, n);

/**
 * In the order worth opening. Per board:
 *   live    what an unsigned browser met on 2 Jan 2027: opens, check (a robot test) or login
 *   link    search address from { title, city, cc, place, days }
 *   page    changes a URL to its page n; without it `more` says how the next results come
 *   host, job   the board's own addresses, and the path of one advert with its id as group 1
 *   text    where a card starts in plain text: a line that fits `at`, with the title `back` lines above
 *   pick    { company, location, via } from the lines after the title, where "employer, then place" is not enough
 */
const BOARDS = {
  google: {
    name: 'Google jobs', live: 'opens', arabic: true, more: 'scroll down, ten more load each time',
    link: ({ title, city, cc, place, days }) => {
      const words = ARABIC.test(title) ? `وظائف ${title} ${arabicCity(city, cc) || countryName(cc, 'ar')}` : `${title} jobs ${city || place}`;
      return `https://www.google.com/search?q=${enc(words)}&udm=8&hl=${ARABIC.test(title) ? 'ar' : 'en'}&gl=${cc.toLowerCase()}${days ? `&tbs=qdr:${days <= 1 ? 'd' : days <= 7 ? 'w' : 'm'}` : ''}`;
    },
    host: '(^|\\.)google\\.[a-z.]+$', attr: 'data-share-url', attrId: 'htidocid=([^&]+)', panel: true,
    url: (id, u) => `https://www.google.com/search?ibp=htl;jobs&q=${enc(u.searchParams.get('q') || 'jobs')}&htidocid=${id}`,
    text: { at: /^.{2,80} • /, back: 2 },
    pick: l => {
      const i = l.findIndex(x => / • /.test(x));
      const [location, via = ''] = i < 0 ? [''] : l[i].split(' • ');
      return { company: i === 0 ? '' : l[0], location, via: via.replace(/^(?:via|عبر|über|via|a través de)\s+/i, ''), used: [0, i] };
    }
  },
  bayt: {
    name: 'Bayt', live: 'opens', arabic: true, countries: [...GULF, 'EG', 'JO', 'LB', 'MA', 'TN', 'DZ', 'IQ', 'LY', 'YE', 'SD', 'PK'],
    link: ({ title, city, cc, days }) => `https://www.bayt.com/${ARABIC.test(title) ? 'ar' : 'en'}/${countrySlug(cc)}/jobs/${enc(slug(title))}-jobs${city ? `-in-${slug(city)}` : ''}/${days ? `?filters%5Bjb_last_modification_date_interval%5D%5B%5D=${days <= 7 ? 2 : 1}` : ''}`,
    page: setParam('page'),
    host: '(^|\\.)bayt\\.com$', job: '^/\\w\\w/[\\w-]+/jobs/[^/?]*-(\\d{5,})/?', stamp: 'data-automation-jobactivedate',
    text: { at: /^(?:Summary|ملخص):/, back: 2 }
  },
  sabbar: {
    name: 'Sabbar', note: 'Its terms do not allow automatic reading. Give the user the link, or read it when they ask you to.', live: 'opens', arabic: true, countries: ['SA'], country: 'SA',
    link: ({ title, city, cc }) => {
      const ar = ARABIC.test(title);
      return `https://sabbar.com/${ar ? 'ar' : 'en'}/jobs/${city ? `c-${enc(slug(ar ? arabicCity(city, cc) : city))}-` : ''}r-${enc(slug(title))}`;
    },
    page: setParam('page'),
    host: '(^|\\.)sabbar\\.com$', job: '^/\\w\\w/jobs/[^/]+/id-([0-9a-f-]{36})',
    text: { at: /^(?:.*\/ (?:Month|شهري\S*) )?(?:Full-time|Part-time|دوام كامل|دوام جزئي)$/, back: 2 }
  },
  gulftalent: {
    words: 'search_keyword', name: 'GulfTalent', live: 'opens', countries: Object.keys(GULFTALENT_COUNTRY), more: 'press the page number under the list; a page number in the link is ignored',
    link: ({ title, city, cc }) => `https://www.gulftalent.com/jobs/search?search_keyword=${enc(title)}&country=${GULFTALENT_COUNTRY[cc]}${GULFTALENT_CITY[city] ? `&city=${GULFTALENT_CITY[city]}` : ''}`,
    host: '(^|\\.)gulftalent\\.com$', job: '^/[\\w-]+/jobs/[^/?]*[-_](\\d{5,})',
    // An address it does not understand gives every job in the region.
    everything: u => !/^\/jobs\/search/.test(u.pathname) || !u.searchParams.get('search_keyword'),
    text: { at: /^\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/, back: 3 }
  },
  naukrigulf: {
    // Arabic titles answer 404 here, also on its Arabic side.
    name: 'Naukrigulf', live: 'opens', countries: GULF,
    link: ({ title, city, cc, days }) => `https://www.naukrigulf.com/${slug(title)}-jobs-in-${city ? slug(city) : countrySlug(cc)}${days ? `?freshness=${days}` : ''}`,
    page: (u, n) => { u.pathname += `-${n}`; },
    host: '(^|\\.)naukrigulf\\.com$', job: '^/[^?]*-jid-(\\d{9,})', idDate: true,
    // Its Arabic side translates the title by machine. The address keeps the employer's own, which other boards carry too.
    ownTitle: /\/([a-z0-9-]+?)-jobs-in-/,
    text: { at: /^\d+ ?- ?\d+ (?:Years|Yrs|سنوات)/i, back: 2 }
  },
  tanqeeb: {
    name: 'Tanqeeb', live: 'opens', arabic: true, countries: Object.keys(TANQEEB_COUNTRY),
    link: ({ title, city, cc, days }) => `https://${TANQEEB_COUNTRY[cc]}.tanqeeb.com/${ARABIC.test(title) ? 'ar/' : ''}jobs/search?keywords=${enc(title)}${TANQEEB_CITY[city] ? `&state=${TANQEEB_CITY[city]}` : ''}${days ? `&search_period=${[1, 3, 7, 14, 30].find(d => d >= days) || 90}` : ''}`,
    page: (u, n) => { u.pathname += `/page/${n}`; },
    host: '(^|\\.)tanqeeb\\.com$', job: '^/(?:ar/)?jobs-in-[^?]*/(\\d+)\\.html',
    text: { at: /^(?:On-site|Remote|Hybrid|في الموقع|عن بعد|عن بُعد|هجين) - /, back: 1 },
    pick: l => {
      const i = l.reduce((last, x, k) => (k > 0 && / - /.test(x) && looksLikePlace(x) ? k : last), -1);
      const [land, ...rest] = (l[i < 0 ? 0 : i] || '').replace(/^(?:On-site|Remote|Hybrid|في الموقع|عن بعد|عن بُعد|هجين) - /, '').split(' - ');
      return { company: i > 0 ? l[i - 1] : '', location: [...rest, land === 'Saudi' ? 'Saudi Arabia' : land].join(', '), used: [0, i - 1, i] };
    }
  },
  wuzzuf: {
    name: 'Wuzzuf', live: 'check', countries: ['EG', 'SA'],
    link: ({ title, city, cc, days }) => `https://wuzzuf.net/search/jobs/?q=${enc(title)}&filters%5Bcountry%5D%5B0%5D=${enc(countryName(cc))}${city ? `&filters%5Bcity%5D%5B0%5D=${enc(city)}` : ''}${days && days <= 7 ? '&filters%5Bpost_date%5D%5B0%5D=within_1_week' : ''}`,
    page: (u, n) => u.searchParams.set('start', n - 1),
    host: '(^|\\.)wuzzuf\\.net$', job: '^/(?:jobs/p|internship)/([0-9a-z]+)-'
  },
  forasna: {
    name: 'Forasna', live: 'check', arabic: true, countries: ['EG'], country: 'EG',
    link: ({ title, city, cc }) => `https://forasna.com/a/${enc(`وظائف-${slug(title)}-في-${slug(arabicCity(city, cc) || 'مصر')}`)}`,
    more: 'use the page buttons under the list',
    host: '(^|\\.)forasna\\.com$', job: '^/job/p/[^?]*-(\\d+)'
  },
  naukri: {
    name: 'Naukri', live: 'opens', countries: ['IN'], country: 'IN',
    link: ({ title, city, days }) => `https://www.naukri.com/${slug(title)}-jobs${city ? `-in-${slug(city)}` : ''}${days ? `?jobAge=${[1, 3, 7, 15].find(d => d >= days) || 30}` : ''}`,
    page: (u, n) => { u.pathname += `-${n}`; },
    host: '(^|\\.)naukri\\.com$', job: '^/job-listings-[^?]*-(\\d{9,})', idDate: true
  },
  stepstone: {
    name: 'StepStone', live: 'opens', countries: ['DE'], country: 'DE',
    link: ({ title, city, days }) => `https://www.stepstone.de/jobs/${enc(slug(title))}${city ? `/in-${enc(slug(city))}` : ''}${days ? `?ag=age_${days <= 1 ? 1 : days <= 7 ? 7 : 30}` : ''}`,
    page: setParam('page'),
    host: '(^|\\.)stepstone\\.de$', job: '^/stellenangebote--[^?]*--(\\d+)-'
  },
  reed: {
    name: 'Reed', live: 'opens', countries: ['GB'], country: 'GB',
    link: ({ title, city, days }) => `https://www.reed.co.uk/jobs/${slug(title)}-jobs${city ? `-in-${slug(city)}` : ''}${days ? `?dateCreatedOffSet=${days <= 1 ? 'today' : days <= 3 ? 'lastthreedays' : days <= 7 ? 'lastweek' : 'lasttwoweeks'}` : ''}`,
    page: setParam('pageno'),
    host: '(^|\\.)reed\\.co\\.uk$', job: '^/jobs/[^/?]+/(\\d+)',
    text: { at: /^(?:\d{1,2} \w+|Yesterday|Today|Just now|\d+ \w+ ago) by /, back: 1 }
  },
  linkedin: {
    name: 'LinkedIn', live: 'login',
    link: ({ title, city, cc, days }) => `https://www.linkedin.com/jobs/search/?keywords=${enc(title)}&location=${enc([city, countryName(cc)].filter(Boolean).join(', '))}${days ? `&f_TPR=r${days * 86400}` : ''}`,
    page: (u, n) => u.searchParams.set('start', (n - 1) * 25),
    // Its own public lists, up to 60 adverts, for someone who is not signed in. The search address asks for an account.
    open: ({ title, city, cc }) => (ARABIC.test(title) ? '' : `https://www.linkedin.com/jobs/${slug(title)}-jobs-${slug(city || countryName(cc))}`),
    // One of its two signed-in lists has links; the other has only this mark on each card, and says every title twice.
    attr: 'componentkey', attrId: '^job-card-component-ref-(\\d{6,})', links: true, twice: true,
    host: '(^|\\.)linkedin\\.com$', job: '^/jobs/view/(?:[^/?]*-)?(\\d{6,})',
    url: id => `https://www.linkedin.com/jobs/view/${id}/`,
    text: { at: /\((?:On-site|Hybrid|Remote|في الموقع|هجين|عن بُعد|عن بعد)\)$/, back: 2 }
  },
  indeed: {
    name: 'Indeed', live: 'check', countries: INDEED,
    link: ({ title, city, cc, days }) => `https://${indeedHost(cc)}.indeed.com/jobs?q=${enc(title)}&l=${enc(city || (cc === 'US' ? '' : countryName(cc)))}${days ? `&fromage=${days}` : ''}`,
    page: (u, n) => u.searchParams.set('start', (n - 1) * 10),
    host: '(^|\\.)indeed\\.com$', attr: 'data-jk', attrId: '^([0-9a-f]{8,})$', job: '^/viewjob\\?(?:.*&)?jk=([0-9a-f]+)',
    url: (id, u) => `https://${u.hostname}/viewjob?jk=${id}`
  },
  ziprecruiter: {
    name: 'ZipRecruiter', live: 'check', countries: ['US', 'CA'],
    link: ({ title, city, days }) => `https://www.ziprecruiter.com/jobs-search?search=${enc(title)}&location=${enc(city)}${days ? `&days=${days}` : ''}`,
    page: setParam('page'),
    host: '(^|\\.)ziprecruiter\\.com$', job: '^/c/[^?]*/Job/[^?]*\\?(?:.*&)?jid=([0-9a-f]+)', keep: ['jid']
  },
  glassdoor: {
    name: 'Glassdoor', live: 'check',
    // The site knows places by its own numbers, so the city goes with the words.
    link: ({ title, place, days }) => `https://www.glassdoor.com/Job/jobs.htm?sc.keyword=${enc(`${title} ${place}`)}${days ? `&fromAge=${days}` : ''}`,
    more: 'press "Show more jobs" under the list',
    host: '(^|\\.)glassdoor\\.[a-z.]+$', job: '^/(?:job-listing|partner/jobListing)[^?]*\\?(?:.*&)?(?:jl|jobListingId)=(\\d+)', keep: ['jl', 'jobListingId'],
    pick: (l, before) => ({ company: (before.filter(x => !/^[\d.]+ ?★?$/.test(x)).pop() || '').replace(/ [\d.]+ ?★?$/, ''), used: [] })
  },
  akhtaboot: {
    // Its Arabic side finds nothing for Arabic titles.
    name: 'Akhtaboot', live: 'opens', countries: ['JO', 'SA', 'AE', 'EG'],
    link: ({ title, city, cc }) => `https://www.akhtaboot.com/en/jobs/search?search%5Bquery%5D=${enc(title)}&search%5Bcp_country_name%5D%5Bvals%5D%5B%5D=${enc(cc === 'AE' ? 'UAE' : countryName(cc))}${city ? `&search%5Bcp_city%5D%5Bvals%5D%5B%5D=${enc(city)}` : ''}`,
    page: setParam('page'),
    host: '(^|\\.)akhtaboot\\.com$', job: '^/\\w\\w/[\\w-]+/jobs/[^/?]+/(\\d+)-',
    text: { at: /^Date Posted:/, back: -1 },
    pick: l => {
      const parts = (l[0] || '').split(' - ');
      const place = parts.length > 1 ? parts.pop() : '';
      return { company: parts.join(' - ').replace(/ -$/, ''), location: place, used: [0] };
    }
  },
  jadarat: {
    name: 'Jadarat', live: 'opens', countries: ['SA'], country: 'SA', more: 'use the page buttons under the list',
    note: 'The link cannot carry the title: type it in the search box of the page. Only Saudi nationals can apply here.',
    link: () => 'https://jadarat.sa/ExploreJobs?JobTab=1',
    host: '(^|\\.)jadarat\\.sa$', text: { at: /^الوظائف المتاحة/, back: 3 },
    pick: l => ({ company: l[0], used: [0] })
  }
};

/** The board a web address belongs to, or ''. */
function boardOf(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return ''; }
  return Object.keys(BOARDS).find(id => new RegExp(BOARDS[id].host, 'i').test(host)) || '';
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** One search address, or '' when the board does not serve that country. */
function searchLink(id, { title, city = '', country, days = 0 }) {
  const b = BOARDS[id];
  const cc = countryCode(country) || '';
  if (!b || !title || !cc || (b.countries && !b.countries.includes(cc))) return '';
  return b.link({ title: String(title).trim(), city, cc, place: city || countryName(cc), days: Math.max(0, Math.round(Number(days) || 0)) });
}

/**
 * Ready search links for every board that fits the plan, in the order worth opening.
 * @param {object} plan - from buildPlan(), or { titles, cities, countries } typed in
 * @param {{days?: number, pages?: number, boards?: string[], titlesPerBoard?: number}} [options] - newer than so many days (default: any age); pages per search
 * @returns {{board, name, live, note?, more?, links: {title, place, url, withoutAccount?, pages: string[]}[]}[]}
 */
function boardLinks(plan, { days = 0, pages = 3, boards = null, titlesPerBoard = 8 } = {}) {
  const countries = [...new Set(list(plan.countries).map(c => countryCode(c.code || c)).filter(Boolean))];
  const cities = list(plan.cities).map(c => {
    if (c.name) return c;
    const spot = resolvePlace(countries.length === 1 ? `${c}, ${countryName(countries[0])}` : c).spots[0];
    return spot ? { name: spot.city, country: spot.cc } : null;
  }).filter(Boolean);
  for (const c of cities) if (!countries.includes(c.country)) countries.push(c.country);
  const places = countries.flatMap(cc => {
    const here = cities.filter(c => c.country === cc);
    // More cities than that: one search of the whole country has them all.
    return here.length > 0 && here.length < 4 ? here.map(c => ({ city: c.name, cc })) : [{ city: '', cc }];
  });
  const asked = list(plan.titles).map(String);
  // The Gulf boards know an Arabic title only in English.
  const latin = [...new Set(asked.map(t => (ARABIC.test(t) ? englishTitle(t) : t)).filter(Boolean))];
  const arabic = [...asked, ...list(plan.also), ...list(plan.local && plan.local.ar), ...list(plan.terms)].filter(t => ARABIC.test(t));
  // Someone who only gave an Arabic title still needs words for the boards that read English alone.
  const english = (latin.length > 0 ? latin : list(plan.terms).filter(t => !ARABIC.test(t)));
  const asking = boardTitles(english, titlesPerBoard);
  const askingArabic = mainTitles(arabic, Math.max(2, Math.ceil(titlesPerBoard / 2)));
  return Object.entries(BOARDS).filter(([id]) => !boards || boards.includes(id)).map(([id, b]) => {
    const titles = id === 'jadarat' ? [asked[0]] : [...asking, ...(b.arabic ? askingArabic : [])];
    const links = places.flatMap(p => titles.map(title => {
      const url = searchLink(id, { title, city: p.city, country: p.cc, days });
      const next = url && b.page ? Array.from({ length: pages - 1 }, (_, i) => { const u = new URL(url); b.page(u, i + 2); return u.href; }) : [];
      const open = url && b.open ? b.open({ title, city: p.city, cc: p.cc }) : '';
      return { title, place: p.city || countryName(p.cc), url, ...(open ? { withoutAccount: open } : {}), pages: next };
    })).filter((l, i, all) => l.url && all.findIndex(x => x.url === l.url) === i);
    return { board: id, name: b.name, live: b.live, ...(b.note ? { note: b.note } : {}), ...(b.more ? { more: b.more } : {}), links };
  }).filter(b => b.links.length > 0);
}

const plainTitle = t => fold(t);

/** Was this search read? A board may send the browser to another of its hosts, reorder the query or add to it. */
function samePage(link, read) {
  try {
    const [a, b] = [new URL(link), new URL(read)];
    const path = u => decodeURIComponent(u.pathname.replace(/\/$/, ''));
    const host = u => u.hostname.replace(/^(?:www|arabic|ar|en|m)\./, ''); // saudi. and egypt. are two sites
    return host(a) === host(b) && path(a) === path(b) && [...a.searchParams].every(([k, v]) => b.searchParams.get(k) === v);
  } catch { return false; }
}

/** Someone who wants to lead several kinds of work needs more words than someone with one title. */
const fullRound = plan => (list(plan.titles).length > 3 && list(plan.titles).some(t => (levelOf(t) || 0) > 5) ? 8 : 4);

/**
 * The boards that open without an account, with the searches still to be read there.
 * @param {object} plan
 * @param {string[]} read - addresses of the pages that were read
 * @param {number} [titles] - how many searches per board belong to a full round
 */
function boardsToRead(plan, read = [], titles = fullRound(plan)) {
  return boardLinks(plan, { pages: 1, titlesPerBoard: titles }).filter(b => b.live === 'opens' && !b.note).map(b => {
    // Each place gets its turn: with several, two or three searches there are a full round.
    const spots = [...new Set(b.links.map(l => l.place))];
    const each = Math.max(2, titles - (spots.length - 1));
    const wanted = spots.flatMap(place => b.links.filter(l => l.place === place).slice(0, each));
    const left = wanted.filter(l => !read.some(r => samePage(l.url, r)));
    return { id: b.board, name: b.name, searches: wanted.length, left: left.map(l => l.url) };
  }).filter(b => b.left.length > 0);
}

// ---------------------------------------------------------------------------
// The script for the page. It also reads saved HTML here, through parseHtml().
// ---------------------------------------------------------------------------

/* Runs inside the page: only looks at what is shown. No request, no click, no change. */
function collect(doc, o) {
  const host = new RegExp(o.host, 'i');
  const job = o.job && new RegExp(o.job, 'i');
  const block = /^(address|article|aside|br|dd|div|dl|dt|fieldset|footer|form|h\d|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|th|thead|tr|ul)$/i;
  const skip = /^(script|style|svg|noscript|template|button|select|option|textarea|input|iframe)$/i;
  const soft = /^(b|strong|em|i|u|mark|bdi|font|wbr)$/i;
  const hidden = n => skip.test(n.tagName) || (typeof getComputedStyle === 'function' ? getComputedStyle(n).display === 'none' : n.gone);
  const away = n => { for (let e = n; e; e = e.parentElement) if (hidden(e)) return true; return false; };
  const linesOf = root => {
    const out = [''];
    const walk = el => {
      let before = false;
      for (const n of el.childNodes) {
        if (n.nodeType === 3) {
          if (n.nodeValue.trim()) before = false;
          out[out.length - 1] += n.nodeValue.replace(/\s+/g, ' ');
        }
        if (n.nodeType !== 1 || hidden(n)) continue;
        const own = block.test(n.tagName);
        if (own || (before && !soft.test(n.tagName))) out.push('');
        else if (before) out[out.length - 1] += ' ';
        walk(n);
        if (own) out.push('');
        before = true;
      }
    };
    walk(root);
    return out.flatMap(l => l.split(/\s·\s|\t/)).map(l => l.replace(/[\s\u200e\u200f]+/g, ' ').trim()).filter(Boolean)
      .reduce((a, l) => { if (a.length && /[,،]$/.test(a[a.length - 1])) a[a.length - 1] += ' ' + l; else a.push(l); return a; }, []);
  };
  const local = href => String(href).replace(/^https?:\/\/([^/?#]+)/i, (m, h) => (host.test(h) ? '' : '!'));
  const shape = p => p.split(/[?#]/)[0].split('/').map(s => (/^\d{4,}$/.test(s) ? '#' : /\d{4}|[0-9a-f]{8}-/.test(s) ? '*#' : /\d|-|%|_/.test(s) ? '*' : s)).join('/') + (/\?.*\d{4}/.test(p) ? '?#' : '');
  const marks = root => (o.attr ? Array.from(root.querySelectorAll('[' + o.attr + ']')) : []).concat(!o.attr || o.links ? Array.from(root.querySelectorAll('a[href]')) : []);
  const body = doc.body || doc;
  // The largest box round a link that holds no other advert; a lone advert has no neighbour to stop at.
  const around = (el, other, lone) => {
    let box = el;
    let lines = linesOf(el);
    for (let up = el.parentElement; up && up !== body; up = up.parentElement) {
      if ((lone && lines.length > 3) || marks(up).some(other)) break;
      const more = linesOf(up);
      if (more.length > 40) break;
      box = up;
      lines = more;
    }
    return { box, lines };
  };
  let best = '';
  /* unknown site */
  if (!job && !o.attr) {
    const groups = {};
    for (const a of marks(doc)) {
      const p = local(a.getAttribute('href'));
      const s = shape(p);
      if (p[0] !== '/' || !/[*#]/.test(s) || away(a) || (linesOf(a)[0] || '').length < 4) continue;
      const g = groups[s] = groups[s] || { size: 0, seen: {}, some: [] };
      if (g.seen[p]) continue;
      g.seen[p] = true;
      g.size++;
      if (g.some.length < 5) g.some.push(a);
    }
    // Menus are bare links; adverts stand in cards of several lines, mostly with a number in the address.
    const weight = s => {
      const g = groups[s];
      const depth = g.some.map(a => around(a, x => { const q = local(x.getAttribute('href')); return shape(q) === s && q !== local(a.getAttribute('href')); }).lines.length);
      return g.size * Math.min(6, depth.reduce((n, d) => n + d, 0) / depth.length - 1) * (/#/.test(s) ? 3 : 1);
    };
    best = (Object.keys(groups).filter(s => groups[s].size > 2).sort((a, b) => groups[b].size - groups[a].size).slice(0, 15).map(s => [weight(s), s]).filter(w => w[0] > 3).sort((a, b) => b[0] - a[0])[0] || [])[1] || '';
  }
  /* end */
  const idOf = el => {
    const own = o.attr && el.getAttribute(o.attr);
    if (own && (!o.links || !el.getAttribute('href'))) return (new RegExp(o.attrId).exec(own) || [])[1];
    const p = local(el.getAttribute('href') || '');
    return job ? (job.exec(p) || [])[1] : best && shape(p) === best ? p : '';
  };
  const cards = new Map();
  for (const el of marks(doc)) {
    const id = idOf(el);
    if (!id || cards.size > 149 || (!o.panel && away(el))) continue;
    const c = cards.get(id) || { el, title: '' };
    cards.set(id, c);
    if (!c.title && !o.panel) c.title = linesOf(el)[0] || '';
  }
  const all = linesOf(body);
  const self = job && (job.exec(local(o.url)) || [])[1];
  const rows = self ? [] : [...cards].map(([id, c]) => {
    const { box, lines } = around(c.el, x => { const i = idOf(x); return i && i !== id; }, cards.size === 1);
    const stamp = o.stamp && box.querySelector('[' + o.stamp + ']');
    return [id, c.el.getAttribute('href') || '', stamp ? stamp.getAttribute(o.stamp) : '', lines[0] === c.title ? '' : c.title, ...lines.slice(0, 16).map(l => l.slice(0, 120))];
  }).filter(r => r.length > 4);
  const ld = Array.from(doc.querySelectorAll('script')).filter(s => /ld\+json/.test(s.getAttribute('type') || '') && /"JobPosting"/.test(s.textContent)).map(s => s.textContent);
  const dialog = o.panel && Array.from(doc.querySelectorAll('[role]')).filter(d => d.getAttribute('role') === 'dialog').map(linesOf).find(l => l.join('').length > 300);
  const h1 = Array.from(doc.querySelectorAll('h1')).filter(h => !hidden(h)).map(h => linesOf(h)[0]).find(Boolean) || '';
  const out = { url: o.url, title: o.title, h1, self: self || '', head: all.filter(l => l.length < 160 && /[\d\u0660-\u0669]/.test(l) && /job|vacanc|result|stellen|offres|empleos|ofertas|vagas|\bof\b|وظ|شاغر|شواغر/i.test(l)).slice(0, 8), cards: rows, ld };
  if (self || rows.length === 0 || ld.length === 1) out.text = all.slice(0, o.max || 400).join('\n').slice(0, o.max || (self || ld.length ? 15000 : 1500));
  if (dialog) out.panel = dialog.join('\n').slice(0, 15000);
  return out;
}

const scriptOptions = id => {
  const { host, job, attr, attrId, links, stamp, panel } = BOARDS[id] || {};
  // A board whose cards carry no link is read from its words, so the script hands back more of them.
  return { host, job, attr, attrId, links, stamp, panel, max: host && !job && !attr ? 12000 : undefined };
};

/**
 * Text of the script to run in the page of that board ('' or an unknown name: any other site).
 * Its answer is an object of short pieces: some browser tools cut every text after 1,000 characters.
 * It leaves two notes in the tab, gone when the tab closes: itself, so that the next page needs only
 * eval(sessionStorage.crewRead), and the adverts already handed over, so that each comes once.
 */
function pageScript(id, plan = null) {
  const want = plan ? wantedWords(plan) : '';
  const o = JSON.stringify(scriptOptions(id)).slice(1, -1);
  // A board it knows needs no guessing.
  const source = (BOARDS[id] ? collect.toString().replace(/\/\* unknown site \*\/[\s\S]*?\/\* end \*\/\n/, '') : collect.toString()).replace(/^\s*\/\/.*\n/gm, '').replace(/\n\s+/g, '\n');
  return `(()=>{const go=()=>{const page=(${source})(document,{${BOARDS[id] ? o : 'host:"^"+location.hostname.replace(/\\./g,"\\\\.")+"$"'},url:location.href,title:document.title});
let had=new Set();try{had=new Set((sessionStorage.crewSeen||'').split(' '))}catch{}
const all=page.cards.length;page.cards=page.cards.filter(c=>!had.has(c[0])&&had.add(c[0]));page.known=all-page.cards.length;
${want ? `const want=new RegExp(${JSON.stringify(want)},'i');const plain=s=>s.toLowerCase().replace(/ß/g,'ss').replace(/ø/g,'o').replace(/ł/g,'l').replace(/đ/g,'d').replace(/æ/g,'ae').normalize('NFD').replace(/[\\u0300-\\u036f\\u064b-\\u0655]/g,'');page.others=[];page.cards=page.cards.filter(c=>{const t=c[3]||(c[4].length<3&&c[5]||c[4]);return want.test(plain(t))||!page.others.push(t.slice(0,60))});
` : ''}try{sessionStorage.crewSeen=[...had].join(' ')}catch{}
${BOARDS[id] ? `page.board=${JSON.stringify(id)};const keep=${JSON.stringify(BOARDS[id].keep || [])};page.cards.forEach(c=>{const [p,q]=c[1].split('?');const k=(q||'').split('&').filter(x=>keep.includes(x.split('=')[0]));c[1]=p+(k.length?'?'+k.join('&'):'')});
` : ''}page.site=location.href.split(/[?#]/)[0];
const cut=s=>String(s).match(/[\\s\\S]{1,900}/g)||[];
page.cards=page.cards.map(c=>c.map(x=>String(x).replace(/ ?¦ ?/g,' | ')).join(' ¦ ').slice(0,950));page.ld=page.ld.map(cut);
for(const k of ['text','panel'])if(page[k])page[k]=cut(page[k]);
return page};
try{sessionStorage.crewRead='('+go+')()'}catch{}return go()})()`;
}

// ---------------------------------------------------------------------------
// A small tree for saved HTML and accessibility trees, with just what collect() uses
// ---------------------------------------------------------------------------

const ATTRIBUTE = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

class Node {
  constructor(tagName, parentElement, source = '') {
    Object.assign(this, { nodeType: 1, tagName, parentElement, childNodes: [], source, attributes: null });
  }
  addText(value) { if (value) this.childNodes.push({ nodeType: 3, nodeValue: value }); }
  getAttribute(name) {
    if (!this.attributes) {
      this.attributes = {};
      for (const m of this.source.matchAll(ATTRIBUTE)) this.attributes[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
    }
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  get textContent() { return this.childNodes.map(n => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join(''); }
  get gone() { return /display:\s*none/i.test(this.source) || (/\bhidden\b/.test(this.source) && this.getAttribute('hidden') !== null); }
  /** Understands "tag", "tag[name]" and "[name]". */
  querySelectorAll(selector) {
    const [, tag, name] = /^(\w*)(?:\[([\w-]+)\])?$/.exec(selector);
    const out = [];
    const walk = el => {
      for (const n of el.childNodes) {
        if (n.nodeType !== 1) continue;
        if ((!tag || n.tagName === tag) && (!name || n.getAttribute(name) !== null)) out.push(n);
        walk(n);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
const RAW = /^(?:script|style|textarea|title|noscript)$/;
const CLOSES = { li: ['li'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'], dt: ['dt', 'dd'], dd: ['dt', 'dd'], option: ['option'], p: ['p'] };
const DEEPEST = 300;

/** One pass over the markup; broken markup gives a flatter tree, never an error. */
function parseHtml(html) {
  const src = String(html || '');
  const low = src.replace(/[A-Z]+/g, s => s.toLowerCase());
  const root = new Node('#document', null);
  let at = root;
  let depth = 0;
  const open = {};
  const leave = () => { open[at.tagName]--; at = at.parentElement; depth--; };
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    at.addText(decodeHtmlEntities(src.slice(i, lt)));
    if (low.startsWith('<!--', lt)) { const end = src.indexOf('-->', lt + 4); if (end < 0) { i = src.length; break; } i = end + 3; continue; }
    const name = (/^<\/?([a-z][a-z0-9-]*)/.exec(low.slice(lt, lt + 40)) || [])[1];
    if (!name && !/^<[!?]/.test(low.slice(lt, lt + 2))) { at.addText('<'); i = lt + 1; continue; }
    // The end of the tag, past quoted values.
    let gt = lt + 1;
    while (gt < src.length && src[gt] !== '>') {
      if (src[gt] === '"' || src[gt] === "'") { const end = src[gt - 1] === '=' ? src.indexOf(src[gt], gt + 1) : -1; if (end > 0) gt = end; }
      gt++;
    }
    if (gt >= src.length) { i = src.length; break; }
    i = gt + 1;
    if (!name) continue;
    if (src[lt + 1] === '/') {
      if (open[name] > 0) { while (at.tagName !== name) leave(); leave(); }
      continue;
    }
    for (const t of CLOSES[name] || []) if (at.tagName === t) leave();
    const el = new Node(name, at, src.slice(lt + 1 + name.length, gt));
    at.childNodes.push(el);
    if (RAW.test(name)) {
      const end = low.indexOf(`</${name}`, i);
      el.addText(src.slice(i, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end;
      continue;
    }
    if (VOID.test(name) || src[gt - 1] === '/' || depth >= DEEPEST) continue;
    at = el;
    depth++;
    open[name] = (open[name] || 0) + 1;
  }
  if (i < src.length) at.addText(decodeHtmlEntities(src.slice(i)));
  return root;
}

/** An accessibility tree as browser tools print it: one node a line, children further in. */
function parseSnapshot(snapshot) {
  const root = new Node('#document', null);
  const stack = [{ indent: -1, el: root }];
  for (const line of String(snapshot || '').split('\n')) {
    const m = /^(\s*)(?:- )?(?:uid=\S+ )?(\/?[A-Za-z]+)(.*)$/.exec(line.slice(0, 5000));
    if (!m) continue;
    const [, space, role, rest] = m;
    while (stack[stack.length - 1].indent >= space.length) stack.pop();
    const parent = stack[stack.length - 1].el;
    if (role === '/url') { parent.attributes = { ...parent.attributes, href: rest.replace(/^:\s*/, '').trim() }; continue; }
    const quoted = /^:?\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
    const name = (quoted ? quoted[1].replace(/\\(.)/g, (_, c) => (c === 'n' ? ' ' : c)) : '').trim() || (/(?:^|\]): (.+)$/.exec(rest) || [])[1] || '';
    const el = new Node(role === 'link' ? 'a' : role === 'button' ? 'button' : role === 'heading' && /level=1\b/.test(rest) ? 'h1' : 'div', parent);
    const href = /(?:href|url)="([^"]*)"/.exec(rest);
    el.attributes = href ? { href: href[1] } : {};
    el.name = name;
    parent.childNodes.push(el);
    if (stack.length < DEEPEST) stack.push({ indent: space.length, el });
  }
  // A node's name repeats its children, so it counts only where no child has words of its own.
  const settle = el => {
    const inner = el.childNodes.map(settle).some(Boolean);
    if (!inner && el.name) el.addText(el.name);
    return inner || Boolean(el.name);
  };
  settle(root);
  for (const a of root.querySelectorAll('a')) if (a.attributes.href === undefined) a.tagName = 'div';
  return root;
}

// ---------------------------------------------------------------------------
// Lines into facts
// ---------------------------------------------------------------------------

const DAY = 86400000;
const iso = t => new Date(t).toISOString().slice(0, 10);
const UNIT = [
  [/^(?:sec|min|hour|hr|h$|stunde|minute|heure|hora|ساع|دقي|دقا|ثاني|ثوان)/i, 0], [/^(?:day|d$|tag|jour|d[ií]a|dia|يوم|أيام|ايام)/i, 1],
  [/^(?:week|wk|w$|woche|semaine|semana|أسب|اسب)/i, 7], [/^(?:month|mo|monat|mois|m[eê]s|شهر|أشهر|اشهر|شهور)/i, 30], [/^(?:year|yr|jahr|an|año|سن|عام)/i, 365]
];
const MONTHS = [['jan', 'يناير'], ['feb', 'فبراير'], ['mar', 'mär', 'مارس'], ['apr', 'أبريل', 'ابريل', 'إبريل'], ['may', 'mai', 'مايو'], ['jun', 'يونيو', 'يونيه'], ['jul', 'يوليو', 'يوليه'], ['aug', 'أغسطس', 'اغسطس'], ['sep', 'سبتمبر'], ['oct', 'okt', 'أكتوبر', 'اكتوبر'], ['nov', 'نوفمبر'], ['dec', 'dez', 'ديسمبر', 'ديسبمر']];
const WEEKDAYS = [['sunday', 'الأحد', 'الاحد'], ['monday', 'الاثنين', 'الإثنين'], ['tuesday', 'الثلاثاء'], ['wednesday', 'الأربعاء', 'الاربعاء'], ['thursday', 'الخميس'], ['friday', 'الجمعة'], ['saturday', 'السبت']];
const DATE_LABEL = /^(?:date posted|posted(?: on)?|reposted|published(?: on)?|active|erschienen|نشرت(?: في)?|نُشرت(?: في)?|تاريخ النشر|تم النشر)\s*:?\s*/i;
const hijri = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' });

/** 23/07/1448 of the Saudi calendar as an ordinary date. */
function fromHijri(d, m, y) {
  let t = Date.UTC(622, 6, 19) + Math.round((y - 1) * 354.367 + (m - 1) * 29.53 + d - 1) * DAY;
  for (let tries = 0; tries < 6; tries++) {
    const [mm, dd, yy] = hijri.format(t).match(/\d+/g).map(Number);
    const off = Math.round((y - yy) * 354.367 + (m - mm) * 29.53) + d - dd;
    if (off === 0) return iso(t);
    t += off * DAY;
  }
  return '';
}

/**
 * The day a line of a card names: 'YYYY-MM-DD'; '' for "30+ days ago", which names none; null for a line that is no date.
 * @param {number} now - epoch ms
 */
function readDate(line, now = Date.now()) {
  const s = digits(line).replace(DATE_LABEL, '').replace(/[,.]$/, '').trim().toLowerCase();
  if (!s || s.length > 40) return null;
  const back = n => iso(now - n * DAY);
  if (/^(?:today|just (?:posted|now)|new today|heute|aujourd'hui|hoy|hoje|اليوم|الآن|للتو|a (?:moment|few \w+) ago)$/.test(s)) return back(0);
  if (/^(?:yesterday|gestern|hier|ayer|ontem|أمس|الأمس|امس)$/.test(s)) return back(1);
  const day = WEEKDAYS.findIndex(names => names.includes(s));
  if (day >= 0) return back((new Date(now).getUTCDay() - day + 7) % 7 || 7);
  const ago = /^(?:(?:vor|il y a|hace|há|منذ|قبل)\s+(.+)|(.+?)\s+ago)$/.exec(s);
  if (ago) {
    const words = (ago[1] || ago[2]).trim();
    if (/\+|أكثر من|اكثر من|more than|over|über|plus de|más de/.test(words)) return '';
    const two = /^(يومين|أسبوعين|اسبوعين|شهرين|سنتين|ساعتين|دقيقتين)/.exec(words);
    const m = /^(\d+|an?|one|eine[mr]?|une?|una?|um|uma)?\s*([^\d\s]+)/.exec(words);
    const unit = m && UNIT.find(([re]) => re.test(two ? two[1].replace(/ين$/, '') : m[2]));
    return unit ? back(unit[1] * (two ? 2 : Number(m[1]) || 1)) : null;
  }
  if (/^(?:30\+|\d+\+) (?:days|weeks|tage)/.test(s)) return '';
  const short = /^(\d{1,3}) ?(h|d|w|mo)$/.exec(s);
  if (short) return back({ h: 0, d: 1, w: 7, mo: 30 }[short[2]] * short[1]);
  let y; let mo; let d;
  const num = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s);
  const word = /^(\d{1,2})\.?\s+([^\d\s.,]+)\.?,?\s*(\d{2,4})?$/.exec(s) || /^([^\d\s.,]+)\.?\s+(\d{1,2}),?\s*(\d{4})?$/.exec(s);
  if (num) [y, mo, d] = num[1].length === 4 ? [+num[1], +num[2], +num[3]] : [+num[3], +num[2], +num[1]];
  else if (word) {
    const [dd, name] = /^\d/.test(word[1]) ? [word[1], word[2]] : [word[2], word[1]];
    mo = MONTHS.findIndex(names => names.some(n => name.startsWith(n))) + 1;
    d = +dd;
    y = word[3] ? +word[3] : 0;
    if (mo === 0) return null;
  } else return null;
  if (y > 0 && y < 100) y += 2000;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (y > 1300 && y < 1600) return fromHijri(d, mo, y) || null;
  if (!y) {
    // No year on the page: the last time that day came round.
    y = new Date(now).getUTCFullYear();
    if (Date.UTC(y, mo - 1, d) > now + DAY) y--;
  }
  return y > 1990 && y < 2100 ? iso(Date.UTC(y, mo - 1, d)) : null;
}

const NOISE = /^(?:.|viewed|\d+ school alumni works? here|easily apply|easy apply|quick apply|1-click apply|apply(?: now| directly.*)?|new|promoted|sponsored|hot|featured|premium|save|saved|share|report|see more|view job|verified|job ad|📣.*|actively (?:hiring|recruiting|reviewing applicants)|be an early applicant|urgently hiring|hiring multiple candidates|multiple (?:openings|vacancies)|active employer|[\d.]+|[\d,]+ reviews|gehalt anzeigen|schnelle bewerbung|passe ich gut zu dieser stelle\??|التقديم السريع|التقديم السهل|قدم الآن|تقدم الآن|جديدة?|إعلان|صاحب عمل نشط|عدة شواغر|حفظ|شارك هذه الوظيفة|أرسل لي وظائف مثل هذه|linkedin|facebook|twitter|whatsapp|see match report|create (?:a )?job alert.*|\*.*premium members.*|easy apply \*|التفاصيل|سجل الدخول للتقديم)$/iu;
const KIND = /^(?:full|part)[- ]?time|^(?:contract|temporary|permanent|internship|freelance|entry level|mid career|management|دوام|عقد|تدريب)|years?\b|\byrs\b|سنوات|سنة|خبرة|experience|festanstellung|vollzeit|teilzeit/i;
const PAY = /(?:\b(?:sar|aed|qar|kwd|bhd|omr|egp|jod|usd|eur|gbp|inr)\b|[$€£₹]|ريال|درهم|جنيه|دينار)\s*\d|\d[\d,.]*\s*k?\s*(?:-|–|to|إلى)\s*[^\d]{0,5}[\d,.]+\s*k?\s*(?:\/|per |a |\b(?:sar|aed|egp|lacs|lakhs)\b|ريال|جنيه|درهم|شهري)|\d\s*\/\s*(?:month|year|شهري)/i;
const NATIONALS = /\b(?:saudi|emirati|qatari|kuwaiti|bahraini|omani|egyptian|jordanian|gcc|uae|ksa)(?:\s+(?:nationals?|citizens?|candidates|applicants))?\s*only\b|\bsaudis only\b|\bsaudi nationals?\b|\bonly (?:for )?(?:saudis?|nationals|citizens)\b|(?:للسعودي|للإماراتي|للقطري|للكويتي|للمواطني|للمصري)\S*(?:\s+فقط)?|سعودي(?:ين|ة)?\s+فقط/i;
const WORK_MODE = [['hybrid', /\bhybrid\b|هجين/i], ['remote', /\bremote\b|home ?office|عن بعد|عن بُعد/i], ['onsite', /\bon-?site\b|في الموقع/i]];

/** A short line that names a country or town, and is not a working time, a wage or a date. */
function looksLikePlace(line) {
  if (!line || line.length > 110 || KIND.test(line) || PAY.test(line) || /[.!?:]\s/.test(line)) return false;
  return resolvePlace(line.replace(/\([^)]*\)/g, '')).countries.length > 0 || /^(?:remote|عن بعد|عن بُعد)\b/i.test(line);
}

const bare = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const same = (a, b) => a === b || (bare(a) !== '' && bare(a) === bare(b));

/** Link of one advert, without anything that follows the reader around. */
function cleanLink(spec, id, href, pageUrl) {
  let u;
  try { u = new URL(href || '/', pageUrl); } catch { return ''; }
  if (spec.url && id) return normalizeJobUrl(spec.url(id, spec.attr ? new URL(pageUrl) : u));
  if (!href || !/^https?:$/.test(u.protocol)) return '';
  if (spec.host) for (const k of [...u.searchParams.keys()]) if (!(spec.keep || []).includes(k)) u.searchParams.delete(k);
  return normalizeJobUrl(u.href);
}

/** One card, [id, href, stamp, title, ...lines], as a row for importJobs(), or null. */
// "3 - 5 YearsRiyadh"
const GLUED = /^(\d+ ?[-–] ?\d+ (?:Years|Yrs|سنوات))(?=\p{L})/gmu;

function rowOf(source, spec, card, { url, now }) {
  const [id, href, stamp, shown, ...given] = card;
  // "3 days ago by Example Ltd" is a date and an employer.
  const lines = given.flatMap(l => l.replace(GLUED, '$1\n').split('\n')).flatMap(l => { const m = /^([^()]{3,25}?) (?:by|von|par) (.{2,80})$/.exec(l); return m && readDate(m[1], now) !== null ? [m[1], m[2]] : [l]; });
  let first = shown || lines.find(l => !NOISE.test(l)) || '';
  const start = Math.max(0, lines.findIndex(l => l === first));
  // "Selected, Duty Manager (Verified job)" for a screen reader, then "Duty Manager" for the eye.
  const again = spec.twice && lines[start + 1];
  if (again && again.length > 3 && first !== again && first.replace(/^[^,،]{2,20}[,،] /, '').replace(/ \([^()]*\)$/, '') === again) first = again;
  const before = lines.slice(0, start).filter(l => !NOISE.test(l));
  const after = lines.slice(start + 1).filter(l => !NOISE.test(l) && !same(l, first) && !(l.startsWith(first) && l.length < first.length + 25));
  let title = first.replace(/\s+\((?:نسخة|copy)\)$| with verification$/i, '').trim();
  if (!title) return null;
  const own = spec.ownTitle && ARABIC.test(title) && spec.ownTitle.exec(href);
  const translated = own ? title : '';
  if (own) title = own[1].split('-').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  const pick = spec.pick ? spec.pick(after, before) : {};
  const used = new Set(pick.used || []);
  const free = test => { const i = after.findIndex((l, k) => !used.has(k) && test(l, k)); if (i >= 0) used.add(i); return i < 0 ? '' : after[i]; };
  let company = pick.company;
  if (company === undefined) {
    const plain = l => !KIND.test(l) && !PAY.test(l) && readDate(l, now) === null && !/^(?:on-?site|remote|hybrid|في الموقع|عن ب)/i.test(l);
    // On an unknown site the employer may be missing; an employer with a place in its name is followed by the place itself.
    company = spec.host ? free(plain) : free((l, k) => l.length < 90 && !/:/.test(l) && plain(l) && (!looksLikePlace(l) || (k === 0 && after.slice(1).some(looksLikePlace))));
  }
  // "bundesweit" or a village nobody lists still stands right after the employer.
  const next = spec.host && !spec.pick ? after[Math.max(...used, -1) + 1] || '' : '';
  const location = pick.location || free(l => looksLikePlace(l)) || (next && next.length < 60 && !KIND.test(next) && !PAY.test(next) && readDate(next, now) === null ? free(l => l === next) : '');
  const when = pick.posted || free(l => readDate(l, now) !== null) || before.find(l => readDate(l, now) !== null) || '';
  let postedAt = /^\d{9,13}$/.test(stamp) ? iso(stamp.length > 11 ? +stamp : stamp * 1000) : readDate(when, now) || '';
  // These two boards put the posting day in front of the advert's number: 281226500100.
  if (!postedAt && spec.idDate && id) postedAt = (+id.slice(4, 6) < 80 && readDate(`${id.slice(0, 2)}-${id.slice(2, 4)}-20${id.slice(4, 6)}`, now)) || '';
  if (postedAt > iso(now + DAY)) postedAt = '';
  const rest = after.filter((l, i) => !used.has(i) && !(spec.twice && readDate(l, now) !== null));
  const salary = rest.find(l => PAY.test(l) && l.length < 90) || '';
  const mode = WORK_MODE.find(([, re]) => [title, location, ...before, ...after].some(l => l.length < 70 && re.test(l)));
  const place = resolvePlace(location);
  const description = [...(translated ? [translated] : []), ...rest, ...(pick.via ? [`Seen through ${spec.name}, advert on ${pick.via}`] : [])].join('\n');
  const row = {
    title, company: String(company || '').replace(/\s+-$/, '').trim(), location: location.replace(/\s*\((?:on-?site|hybrid|remote)\)$/i, ''),
    country: spec.country || (place.countries.length === 1 ? place.countries[0] : ''),
    url: cleanLink(spec, id, href, url), source,
    ...(postedAt ? { postedAt } : {}), ...(description ? { description, descriptionStatus: 'partial' } : {}),
    ...(mode ? { workMode: mode[0] } : {}), ...(spec.host && id ? { requisitionId: decodeURIComponent(id) } : {}), ...(salary ? { salary } : {})
  };
  return row.url || row.company ? row : null;
}

// ---------------------------------------------------------------------------
// Adverts
// ---------------------------------------------------------------------------

const FACT = /^(?:nationality|preferred nationality|residence location|gender|arabic fluency|language|languages|الجنسية|جنس|الجنس|بلد الإقامة|مكان الإقامة|اللغة|اللغات)$/i;
const NO_FACT = /^(?:not specified|any|any nationality|unspecified|أي|غير محدد|أي جنسية)$/i;
const ADVERT_END = /^(?:similar jobs|more jobs.*|related jobs|(?:people|candidates) (?:who|also).*|compare your profile.*|report this (?:job|listing)|disclaimer.*|jobs you may.*|أبلغ عن هذه الوظيفة|وظائف مشابهة|الأشخاص الذين.*|تنويه.*|ähnliche jobs.*)$/i;

/** What the page says beside the text: "Nationality" on one line, "Saudi Arabia" on the next. */
function factsOf(lines) {
  const out = [];
  lines.forEach((l, i) => {
    const value = lines[i + 1] || '';
    if (FACT.test(l) && value && value.length < 120 && !NO_FACT.test(value) && !FACT.test(value)) out.push(`${/^الجنس$|^جنس$/.test(l) ? 'الجنس' : l}: ${value}`);
    else if (l.length < 90 && NATIONALS.test(l)) out.push(l);
  });
  return [...new Set(out)];
}

const dayOf = v => { const t = /^\d{4}-\d\d-\d\d/.test(v || '') ? Date.parse(String(v).slice(0, 10)) : Date.parse(v || ''); return Number.isFinite(t) ? iso(t) : ''; };
const eachOnce = text => [...new Set(String(text).split(/\s*[,،]\s*/).filter(Boolean))].join(', ');

/** One advert's own page: structured data and the words on the page together. */
function advertOf(source, spec, page, { url, now }) {
  const posting = page.postings[0] || {};
  const all = String(page.text || '').split('\n').map(l => l.trim()).filter(l => l && !NOISE.test(l));
  // Plain text has no heading: only a line that the tab title or the address repeats is taken for the title.
  const clues = [bare(String(page.title || ''))];
  try { clues.push(bare(decodeURIComponent(new URL(url).pathname.replace(/\/$/, '').split('/').pop()))); } catch { /* an odd address gives no clue */ }
  const spot = l => Math.min(...clues.map(c => c.indexOf(bare(l))).filter(n => n >= 0));
  const title = posting.title || page.h1 || all.slice(0, 80).filter(l => bare(l).length > 3 && !/^(?:find |search )?(?:jobs?|careers?|home|وظائف|الوظائف)$/i.test(l) && spot(l) < Infinity).sort((a, b) => spot(a) - spot(b) || b.length - a.length)[0] || '';
  if (!title) return null;
  const tail = all.slice(Math.max(0, all.findIndex(l => l === page.h1 || l === title)) + 1);
  const end = tail.findIndex(l => ADVERT_END.test(l));
  const lines = end > 3 ? tail.slice(0, end) : tail;
  const top = lines.slice(0, 12);
  const company = posting.company || top.slice(0, 2).find(l => readDate(l, now) === null && !KIND.test(l) && !/^(?:on-?site|remote|hybrid|في الموقع|عن بُ?عد|هجين)$/i.test(l)) || '';
  const structured = String(posting.description || '').trim();
  const seen = lines.join('\n');
  // Some boards strip every line break from the structured text; then the page itself reads better.
  const body = structured.length > 200 && (structured.includes('\n') || structured.length < 600 || seen.length < structured.length) ? structured : seen || structured;
  const description = [...factsOf(lines).filter(f => !body.includes(f)), body].filter(Boolean).join('\n');
  const location = eachOnce(posting.location || top.find(l => l !== company && looksLikePlace(l)) || '');
  const place = resolvePlace(location);
  const postedAt = dayOf(posting.postedAt) || readDate(top.find(l => readDate(l, now) !== null) || '', now);
  const deadlineAt = dayOf(posting.deadlineAt);
  const salary = top.find(l => PAY.test(l) && l.length < 90);
  return {
    title, company, location, country: spec.country || (place.countries.length === 1 ? place.countries[0] : ''),
    url: cleanLink(spec, page.self, url, url) || normalizeJobUrl(posting.url || ''), source,
    ...(postedAt ? { postedAt } : {}), ...(deadlineAt ? { deadlineAt } : {}), description, descriptionStatus: description.length >= 400 ? 'full' : 'partial',
    ...(posting.remoteStatus ? { workMode: posting.remoteStatus } : {}), ...(spec.host && page.self ? { requisitionId: page.self } : {}), ...(salary ? { salary } : {})
  };
}

/** Google's side panel for the advert that was pressed. Its full text may stand on a board that refuses programs. */
function panelOf(text, { now }) {
  const lines = text.split('\n').flatMap(l => l.split(/\s·\s/)).map(l => l.trim()).filter(Boolean);
  const i = lines.findIndex(l => /^(?:via|عبر) \S/i.test(l));
  const from = lines.findIndex(l => /^(?:job description|الوصف الوظيفي|نبذة عن الوظيفة)$/i.test(l));
  if (i < 3 || from < 0) return null;
  const end = lines.findIndex((l, k) => k > from && /^(?:show full description|report this listing|الإبلاغ عن.*|عرض الوصف.*)$/i.test(l));
  const cut = end > 0 && /^(?:show|عرض)/i.test(lines[end]);
  const place = resolvePlace(lines[i - 1]);
  const posted = lines.slice(i, from).map(l => readDate(l, now)).find(Boolean);
  const roads = lines.slice(i, from).map(l => (/^(?:apply (?:directly )?on|التقديم (?:مباشرة )?على)\s+(.+)$/i.exec(l) || [])[1]).filter(Boolean);
  const body = [...lines.slice(from + 1, end > 0 ? end : undefined), ...(roads.length > 0 ? [`Apply on: ${roads.join(', ')}`] : [])].join('\n');
  return {
    title: lines[i - 3], company: lines[i - 2], location: lines[i - 1], country: place.countries.length === 1 ? place.countries[0] : '', 
    // Every panel has the address of the whole search. Without a link the row joins the one from the list by title, employer and place.
    url: '', source: 'google',
    ...(posted ? { postedAt: posted } : {}), description: body, descriptionStatus: cut || body.length < 400 ? 'partial' : 'full'
  };
}

// ---------------------------------------------------------------------------
// Embedded data
// ---------------------------------------------------------------------------

const textOf = v => (v && typeof v === 'object' ? textOf(Array.isArray(v) ? v.map(textOf).filter(Boolean).join(' / ') : v.name || v.title || v.label || [v.city || v.addressLocality, v.country || v.addressCountry].map(x => textOf(x)).filter(Boolean).join(', ')) : v === null || v === undefined || v === true ? '' : String(v).trim());
const field = (o, names) => textOf(names.map(n => o[n]).find(v => v !== undefined && v !== null && v !== ''));

/** Objects in a page's own data that look like adverts: a title, with an employer or a link. */
function rowsFromState(state, source, url) {
  const rows = [];
  const queue = [state];
  for (let i = 0; i < queue.length && i < 200000; i++) {
    const o = queue[i];
    if (!o || typeof o !== 'object') continue;
    const title = Array.isArray(o) ? '' : field(o, ['jobTitle', 'job_title', 'title', 'position', 'designation']);
    const company = title && field(o, ['company', 'companyName', 'company_name', 'employer', 'employerName', 'hiringOrganization', 'organization']);
    const href = title && field(o, ['jobUrl', 'job_url', 'jobLink', 'absolute_url', 'canonicalUrl', 'url', 'link', 'href', 'applyUrl']);
    if (title && company && title.length < 200) {
      const description = stripTagsLinear(field(o, ['description', 'jobDescription', 'snippet', 'summary']));
      const at = o.datePosted || o.postedAt || o.posted_at || o.publishedAt || o.createdAt || o.postedDate;
      const when = typeof at === 'number' ? iso(at > 1e12 ? at : at * 1000) : /^\d{4}-\d\d-\d\d/.test(at || '') ? at.slice(0, 10) : '';
      const location = field(o, ['location', 'jobLocation', 'formattedLocation', 'locationName', 'city', 'place']);
      const place = resolvePlace(location);
      rows.push({ title, company, location, country: place.countries.length === 1 ? place.countries[0] : '', url: href ? cleanLink({}, '', href, url) : '', source, ...(when ? { postedAt: when } : {}), ...(description ? { description, descriptionStatus: description.length >= 400 ? 'full' : 'partial' } : {}) });
      continue;
    }
    queue.push(...Object.values(o).slice(0, 5000));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Reading a page
// ---------------------------------------------------------------------------

const CHECK = /just a moment|security verification|verify(?:ing)? (?:that )?you are (?:a |not a )?(?:human|robot|bot)|additional verification required|unusual traffic|humans only|pardon our interruption|are you a robot|security check|captcha|access denied|تأكيد أنك لست|التحقق من أنك/i;
const LOGIN = /join linkedin|sign in to (?:see|view|continue|linkedin)|log ?in to (?:see|view|continue)|please (?:log|sign) ?in|already on linkedin|سجل الدخول للمتابعة|سجّل الدخول/i;
const LOGIN_URL = /\/(?:authwall|login|signin|sign-in|log-in|uas\/login|checkpoint|ivlmlogin|account\/login)\b/i;
const EMPTY = /\bno (?:matching )?(?:jobs?|results|vacancies)(?: were)? (?:found|match|available)|(?:^|\n)no results\W{0,3}(?:\n|$)|\bno matching jobs|did not match any (?:jobs?|documents|results)|couldn'?t find any (?:\w+ )?(?:jobs?|results|vacanc)|\b0 (?:jobs?|results)\b|لا توجد (?:وظائف|نتائج)|لم يتم العثور على (?:أي |اي )?(?:وظائف|وظيفة|نتائج)|keine (?:passenden )?(?:jobs|stellen|treffer)/i;
const COUNTS = [
  /\d\s*(?:-|–|to|bis|à)\s*[\d.,]+\s+(?:of|von|sur|de)\s+(\d[\d.,]*)/i, /عدد الوظائف\s*:?\s*([\d][\d.,]*)/,
  /([\d][\d.,]*)\+?\s+(?:[^\d\n]{0,70}?\s)?(?:jobs?|vacanc|results|open roles|stellen|offres|empleos|ofertas|vagas|وظيف|وظائف|شاغر|شواغر)/i
];

/** How many results the page says there are, or null. */
function totalOf(lines) {
  for (const re of COUNTS) for (const l of lines) {
    const m = re.exec(digits(l).slice(0, 200));
    if (m && !/^(?:20[2-3]\d)$/.test(m[1])) return Number(m[1].replace(/[.,]/g, '')) || 0;
  }
  return null;
}

/** Cards of a page given as plain text. Only where the board's cards have a line that marks them: guessing would invent jobs. */
function cardsFromLines(spec, lines) {
  const useful = lines.filter(l => !NOISE.test(l));
  const rule = spec.text;
  const starts = [];
  useful.forEach((l, i) => { if (rule.at.test(l) && i - rule.back >= 0 && i - rule.back < useful.length) starts.push(i - rule.back); });
  // Where the marking line stands above the title, it belongs to the card below it.
  const lead = Math.max(0, -rule.back);
  return starts.filter((s, i) => i === 0 || s > starts[i - 1]).map((s, i, all) => ['', '', '', useful[s], ...useful.slice(s - lead, Math.min(all[i + 1] - lead || s + 9, s + 16))]);
}

const asObject = v => { if (typeof v !== 'string') return v; try { return asObject(JSON.parse(v)); } catch { return null; } };

/**
 * Turns whatever a browser gave for one page into rows for importJobs(). Pass the best you have:
 * the answer of pageScript() as `json`, or `html`, `snapshot` (accessibility tree), or plain `text`.
 * `json` may also be JSON-LD or the page's own data.
 * @param {{url: string, title?: string, json?: object|string, html?: string, snapshot?: string, text?: string, board?: string, now?: number}} input - `title` is the tab's title
 * @returns {{board, kind: 'list'|'advert'|'empty'|'check'|'login'|'unread', searched: boolean, total: number|null, shown: number, rows: object[], note: string}}
 *   `searched` is true only when a result list was really read.
 */
function readBoardPage({ url = '', json = null, html = '', snapshot = '', text = '', title = '', board = '', now = Date.now() } = {}) {
  const given = asObject(json);
  // The script hands long texts over in pieces, and a card as one line.
  const whole = v => (Array.isArray(v) ? v.join('') : v);
  const fromScript = given && !Array.isArray(given) && Array.isArray(given.cards)
    ? { ...given, cards: given.cards.map(c => (typeof c === 'string' ? c.split(/ ?¦ ?/) : c)), ld: list(given.ld).map(whole), text: whole(given.text), panel: whole(given.panel) } : null;
  // Some browser tools hide an address with a search in it; the board and the page without the search still come through.
  const address = [url, fromScript && fromScript.url, fromScript && fromScript.site].find(u => /^https?:\/\//i.test(u || '')) || '';
  const named = board || (fromScript && fromScript.board);
  const id = BOARDS[named] ? named : boardOf(address);
  const spec = BOARDS[id] || {};
  let hostName = '';
  try { hostName = new URL(address).hostname.toLowerCase(); } catch { /* text alone is fine */ }
  const source = id || 'web';
  const ctx = { url: address || 'https://unknown.invalid/', now };
  const options = { ...scriptOptions(id), host: spec.host || `^${hostName.replace(/\./g, '\\.')}$`, url: address, max: 60000 };

  let page = fromScript;
  if (!page && html) { const doc = parseHtml(html); page = collect(doc, { ...options, title: (doc.querySelector('title') || {}).textContent || '' }); }
  if (!page && snapshot) page = collect(parseSnapshot(snapshot), { ...options, title: '' });
  page = { h1: '', self: '', head: [], cards: [], ld: [], ...page, title: (page && page.title) || title };
  // "3 - 5 YearsRiyadh": plain text glues what stood side by side.
  const lines = String(text || page.text || '').replace(GLUED, '$1\n').split(/\n|\t|\s·\s/).map(l => l.replace(/[\s\u200e\u200f]+/g, ' ').trim()).filter(Boolean);
  if (text && !page.text) page.text = text;
  if (!page.self && options.job && address) page.self = (new RegExp(options.job, 'i').exec(address.replace(/^https?:\/\/[^/]+/i, '')) || [])[1] || '';

  const ld = given && !fromScript ? [JSON.stringify(given)] : list(page.ld).map(String);
  page.postings = extractJsonLdJobPostings(ld.map(s => `<script type="application/ld+json">${s.replace(/</g, '\\u003c')}</script>`).join('')).filter(p => p.title);

  const head = [String(page.title), ...list(page.head), ...lines.slice(0, 120)];
  const total = totalOf(head);
  const others = list(page.others).length;
  const before = (Number(page.known) || 0) + others; // cards handed over by an earlier page of the tab, and those of other work
  const answer = (kind, rows, note = '') => ({ board: source, kind, searched: kind === 'list' || kind === 'empty', total: kind === 'list' ? total : kind === 'empty' ? 0 : null, shown: rows.length + before, ...(before > others ? { known: before - others } : {}), ...(others > 0 ? { otherWork: others } : {}), rows, note });

  if (page.panel && spec.panel) { const row = panelOf(page.panel, ctx); if (row) return answer('advert', [row]); }
  if (spec.panel && text && /^(?:job description|الوصف الوظيفي|نبذة عن الوظيفة)$/im.test(text)) { const row = panelOf(text, ctx); if (row) return answer('advert', [row]); }

  // The page of one advert also shows similar ones: those are not a search.
  if (page.self) page.cards = [];
  const words = [page.title, page.text, ...lines.slice(0, 60)].join('\n').slice(0, 6000);
  let listed = page.cards.map(c => rowOf(source, spec, c.map(x => String(x ?? '')), ctx)).filter(Boolean);
  // An unknown site must look like a job list: most cards with a place or a date.
  if (!spec.host) {
    const sound = listed.filter(r => r.location || r.postedAt);
    listed = sound.length >= listed.length / 2 ? sound : [];
  }
  if (listed.length === 0 && before > 0) return answer('list', []);
  if (listed.length === 0) {
    if (/\/sorry\/|__cf_chl|\/cdn-cgi\//.test(address) || (CHECK.test(words) && words.length < 4000)) return answer('check', [], 'The site asks whether a person is there. Stop, and let the user open it.');
    if (LOGIN_URL.test(address) || (LOGIN.test(words) && words.length < 3000)) return answer('login', [], 'The site wants the user to sign in. Stop, and let the user do it.');
    if ((page.self && page.text) || page.postings.length === 1) {
      const row = advertOf(source, spec, page, ctx);
      if (row) return answer('advert', [row]);
    }
    if (page.self) return answer('unread', [], 'This is the page of one advert, and its text was not found. Wait until it has loaded, or pass the HTML.');
  }
  // GulfTalent answers words it cannot find with every job of the city.
  const asked = spec.words && address ? tokensOf(new URL(address).searchParams.get(spec.words) || '').filter(w => w.length > 3) : [];
  if (asked.length > 0 && listed.length > 9 && ![...listed.map(r => r.title), ...list(page.others)].some(t => asked.some(w => plainTitle(t).includes(w.slice(0, 6))))) return { ...answer('empty', []), note: 'The board found nothing for these words and shows all its jobs instead.' };
  let rows = listed;
  if (rows.length === 0 && page.postings.length > 1) rows = page.postings.map(p => ({ title: p.title, company: p.company, location: p.location, country: resolvePlace(p.location).countries[0] || '', url: cleanLink({}, '', p.url, ctx.url), source, ...(dayOf(p.postedAt) ? { postedAt: dayOf(p.postedAt) } : {}), ...(p.description ? { description: p.description, descriptionStatus: p.description.length >= 400 ? 'full' : 'partial' } : {}) })).filter(r => r.url || r.company);
  if (rows.length === 0 && given && !fromScript) rows = rowsFromState(given, source, ctx.url);
  if (rows.length === 0 && (text || page.text) && spec.text) rows = cardsFromLines(spec, lines).map(c => rowOf(source, spec, c, ctx)).filter(r => r && r.company);

  if (rows.length > 0) {
    const out = answer('list', rows);
    if (spec.everything && address && spec.everything(new URL(address))) return { ...out, searched: false, note: 'The address was not understood by the site: this page lists every job, not the search.' };
    if (!spec.host && listed.length > 0) out.note = 'Read by a general rule, not one made for this site: compare the first rows with the page before saving.';
    if (!rows.some(r => r.url)) out.note = spec.note || 'No links in what was given. Run the page script or pass the HTML to get them.';
    return out;
  }
  if (total === 0 || (total === null && (EMPTY.test(words) || EMPTY.test(head.join('\n'))))) return answer('empty', []);
  return answer('unread', [], text && !html && !snapshot && !fromScript ? 'Plain text does not show where one job ends here. Run the page script, or pass the HTML.' : 'Nothing on this page looks like a list of jobs. Wait until it has loaded and read it once more.');
}

module.exports = { BOARDS, boardLinks, boardsToRead, searchLink, boardOf, pageScript, readBoardPage, readDate, parseHtml };
