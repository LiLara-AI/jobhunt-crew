'use strict';

/**
 * JobHunt Crew — Search plan
 *
 * Turns the user's preferences into one plan: widened titles, places, and every source
 * worth searching for that country and field, each marked api, web or browser.
 *
 * @module lib/discovery/search-plan
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fold, readPacked, countryName, countryCode, languagesOf, cityNames, resolvePlace, nutsForCity, neighboursOf, REGIONS } = require('./places');
const { searchLink } = require('./board-pages');
const { widenTitles, searchTerms, mainTitles, boardTitles, localTitles, levelOf } = require('./titles');
const { SEARCHES } = require('./sources');

const list = v => (Array.isArray(v) ? v : v ? [v] : []).map(x => String(x == null ? '' : x).trim()).filter(Boolean);

/** Reads what the user wants from the workspace. Newer names win; older workspaces keep working. */
function readPreferences(workspace) {
  const read = name => {
    try { return JSON.parse(fs.readFileSync(path.join(workspace, name), 'utf8')) || {}; } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`${name} could not be read (${err.message})`);
      return {};
    }
  };
  const crew = read(path.join('.crew', 'dossier.json'));
  const dossier = Object.keys(crew).length > 0 ? crew : read('dossier.json');
  const p = { ...read('search-config.json'), ...(dossier.preferences || {}) };
  const places = p.targetLocations || p.locations || {};
  const limits = p.knockouts || {};
  const first = (...options) => options.map(list).find(o => o.length > 0) || [];
  return {
    titles: first(p.titles, p.targetTitles),
    countries: first(p.countries, p.targetCountries, places.countries),
    cities: first(p.cities, p.targetCities, Array.isArray(places) ? places : places.cities),
    workModes: first(p.workModes, places.workModes),
    fields: list(p.fields),
    refuses: [...list(p.refuses), ...list(p.excludedIndustries), ...list(limits.excludedIndustries)],
    excludedCompanies: [...list(p.excludedCompanies), ...list(limits.excludedCompanies)],
    level: String(p.targetSeniority || limits.seniorityFloor || '')
  };
}

const isRemoteWord = s => /remote|عن بعد|t[ée]l[ée]travail|remoto|home ?office/i.test(s);

/** Countries and cities as codes and names the engine knows, plus what it could not place. */
function readPlaces({ countries, cities, workModes }) {
  const codes = new Set();
  const found = [];
  const unknown = [];
  let remote = workModes.some(isRemoteWord);
  for (const name of countries) {
    if (isRemoteWord(name)) { remote = true; continue; }
    const code = countryCode(name);
    if (code) codes.add(code);
    else if (REGIONS[fold(name)]) REGIONS[fold(name)].forEach(c => codes.add(c));
    else unknown.push(name);
  }
  const named = [...codes];
  for (const city of cities) {
    if (isRemoteWord(city)) { remote = true; continue; }
    // "Birmingham" with "United Kingdom" chosen is the British one.
    const tries = named.length > 0 ? named.map(c => `${city}, ${countryName(c)}`) : [city];
    const spot = tries.map(t => resolvePlace(t).spots[0]).find(Boolean) || resolvePlace(city).spots[0];
    if (!spot) { unknown.push(city); continue; }
    codes.add(spot.cc);
    found.push({ name: spot.city, country: spot.cc, lat: spot.lat, lon: spot.lon, regions: nutsForCity(spot.city, spot.cc) });
  }
  return { countries: [...codes], cities: found, remote, remoteOnly: remote && workModes.length > 0 && workModes.every(isRemoteWord), unknown };
}

// shortcut: about a minute of extra reading per system, raise it if remote seekers still miss employers.
const NEIGHBOURS_PER_SYSTEM = { lever: 60, personio: 60, workable: 60, workday: 0, oracle: 0, manatal: 0, successfactors: 0, zoho: 0, smartrecruiters: 0, phenom: 0, taleo: 0, avature: 0, eightfold: 0, recruiterflow: 0 };

// What one search can read in a few minutes, best employers first: [hiring here in this field, all others].
// shortcut: in the very large markets (US, UK) this leaves boards out, and the coverage report says how many.
const MOST_PER_SYSTEM = { workday: [200, 40], oracle: [150, 40], manatal: [60, 15], successfactors: [150, 0], zoho: [200, 30], smartrecruiters: [200, 30], phenom: [60, 5], taleo: [60, 5], avature: [40, 5], eightfold: [60, 5], breezy: [200, 60], jazzhr: [200, 60], recruiterflow: [60, 10], trakstar: [100, 20] };
const MOST = [600, 300];

let boardDirectory = null;
/** Employer boards that had openings in these countries, best match for the field first. */
function employersFor({ countries, remote, fields }) {
  if (!boardDirectory) boardDirectory = { ...readPacked('employer-boards.json.gz').boards, ...readPacked('more-boards.json.gz').boards };
  const counts = s => Object.fromEntries(String(s).split(' ').filter(Boolean).map(x => x.split(':')).map(([k, n]) => [k, Number(n)]));
  const picked = [];
  const neighbours = remote ? neighboursOf(countries) : new Set();
  for (const [ats, rows] of Object.entries(boardDirectory)) {
    const abroad = [];
    for (const [slug, company, openings, where, what] of rows) {
      const places = counts(where);
      const inPlace = countries.reduce((n, c) => n + (places[c] || 0), 0) + (remote ? places.remote || 0 : 0);
      const unclear = places['?'] || 0;
      const kinds = counts(what);
      const inField = fields.reduce((n, f) => n + (kinds[f] || 0), 0);
      const share = inField / Math.max(1, openings);
      const hiresIn = Object.keys(places).filter(c => c !== '?' && c !== 'remote');
      const inCountry = countries.some(c => places[c]);
      // A remote post is often filed under the head office only: "Paris", open to Portugal.
      const near = hiresIn.filter(c => neighbours.has(c)).length;
      if (!inCountry && !places.remote && near > 0 && inField > 0) { abroad.push({ ats, slug, company, tier: 4, hiresIn, weight: near * share }); continue; }
      if (inPlace === 0 && unclear === 0) continue;
      // These sites list every opening of a group without a country: only worth reading where a fair part of it is here.
      if (ats === 'successfactors' && !(inPlace >= openings * 0.05 || (inPlace >= 5 && openings <= 1500))) continue;
      // First: right country and field. Then: right country. Last: boards that never say where.
      // Employers abroad with "remote" posts come last: few of those posts are open to other countries.
      const tier = inCountry && inField > 0 ? 1 : inCountry ? 2 : 3;
      if (tier === 3 && (inField === 0 || (hiresIn.length > 0 && !(remote && places.remote)))) continue;
      picked.push({ ats, slug, company, tier, hiresIn, openings, weight: inPlace * (0.1 + share) });
    }
    picked.push(...abroad.sort((a, b) => b.weight - a.weight).slice(0, NEIGHBOURS_PER_SYSTEM[ats] ?? 240));
  }
  const count = {};
  const inOrder = picked.sort((a, b) => a.tier - b.tier || b.weight - a.weight).map(({ weight, ...e }) => e);
  const kept = inOrder.filter(e => {
    if (e.tier === 4) return true;
    const group = e.tier === 1 ? 0 : 1;
    const key = `${e.ats}${group}`;
    count[key] = (count[key] || 0) + 1;
    return count[key] <= (MOST_PER_SYSTEM[e.ats] || MOST)[group];
  });
  return Object.assign(kept, { leftOut: inOrder.length - kept.length });
}

const JOB_WORD = { ar: 'وظائف', de: 'Stellenangebote', fr: 'offres d\'emploi', es: 'ofertas de empleo', it: 'offerte di lavoro', nl: 'vacatures', pt: 'vagas de emprego', pl: 'oferty pracy', sv: 'lediga jobb', da: 'ledige job', no: 'ledige stillinger', fi: 'avoimet työpaikat', cs: 'nabídka práce', ro: 'locuri de munca', hu: 'állás', el: 'θέσεις εργασίας' };
// As adverts spell them; the place list keeps simplified forms for matching.
const ARABIC_CITY = { Riyadh: 'الرياض', Jeddah: 'جدة', Dammam: 'الدمام', Khobar: 'الخبر', 'Al Khobar': 'الخبر', Mecca: 'مكة', Makkah: 'مكة', Medina: 'المدينة المنورة', Dubai: 'دبي', 'Abu Dhabi': 'أبوظبي', Sharjah: 'الشارقة', Doha: 'الدوحة', 'Kuwait City': 'الكويت', Manama: 'المنامة', Muscat: 'مسقط', Cairo: 'القاهرة', Giza: 'الجيزة', Alexandria: 'الإسكندرية', Amman: 'عمّان', Beirut: 'بيروت', Baghdad: 'بغداد', Casablanca: 'الدار البيضاء', Rabat: 'الرباط', Tunis: 'تونس', Algiers: 'الجزائر' };
const MOST_SEARCHES = 24; // what an assistant can run before the user loses patience
function remoteArea(countries) {
  const wide = ['europe', 'mena', 'latam', 'north america', 'apac', 'africa'].find(r => countries.some(c => REGIONS[r].includes(c)));
  return wide ? wide.replace(/^./, c => c.toUpperCase()) : 'worldwide';
}
const slug = s => fold(s).replace(/ /g, '-');

function fillUrl(template, { title, city, country }) {
  const place = city || countryName(country);
  return template
    .replace('{CC}', country).replace('{cc}', country.toLowerCase().replace(/^gb$/, 'uk')).replace('{country-slug}', slug(countryName(country)).replace('united-arab-emirates', 'uae'))
    .replace('{q-slug}', encodeURIComponent(slug(title))).replace('{place-slug}', encodeURIComponent(slug(place)))
    .replace('{q}', encodeURIComponent(title)).replace('{place}', encodeURIComponent(place));
}

/**
 * @param {object} prefs - from readPreferences(), or the same keys typed in
 * @param {{also?: string[], employers?: object[]}} [options] - extra titles the assistant adds from its own knowledge; employer boards to read first
 */
function buildPlan(prefs, { also = [], employers: ownBoards = [] } = {}) {
  const titles = list(prefs.titles);
  if (titles.length === 0) throw new Error('No job title yet. Ask the user what work they want, then plan again.');
  const places = readPlaces({ countries: list(prefs.countries), cities: list(prefs.cities), workModes: list(prefs.workModes) });
  if (places.countries.length === 0 && !places.remote) throw new Error('No country yet. Ask the user where they want to work (or if remote is fine), then plan again.');

  const languages = [...new Set(places.countries.flatMap(languagesOf).concat('en'))];
  const widened = widenTitles(titles, languages, list(also));
  const fields = [...new Set([...widened.fields, ...list(prefs.fields).map(f => fold(f))])];
  const terms = searchTerms(widened, languages);
  const ctx = { terms, countries: places.countries, cities: places.cities, remote: places.remote, fields };

  const catalogue = require('./data/job-sources.json');
  const fits = s => (s.countries.includes('*') || s.countries.some(c => places.countries.includes(c)) ||
      (s.countries.includes('EU') && places.countries.some(c => REGIONS.europe.includes(c)))) &&
    (!s.fields || s.fields.some(f => fields.includes(f))) && (!s.remote || places.remote);
  // Boards with the most open adverts in the user's countries come first, then the rest as listed.
  const rank = (s, countries = places.countries) => Math.min(...countries.map(c => (catalogue.order[c] || ['linkedin', 'indeed']).indexOf(s.id)).map(i => (i < 0 ? 999 : i)), 999);
  const sources = catalogue.sources.filter(fits).sort((a, b) => rank(a) - rank(b));

  const local = widened.terms.filter(t => t.lang && t.lang !== 'en' && languages.includes(t.lang));
  const spots = places.cities.length > 0 ? places.cities : places.countries.map(c => ({ name: '', country: c }));
  const main = mainTitles(titles, 4);
  // Where the single adverts of a board live, for a search engine.
  const siteOf = (s, country) => s.adverts || fillUrl(s.url, { title: main[0], city: '', country }).replace(/^https?:\/\/(?:www\.)?/, '').split('/')[0];
  const assisted = sources.filter(s => s.mode !== 'api').map(s => {
    const country = places.countries.find(c => s.countries.includes(c)) || places.countries[0] || 'US';
    const mine = spots.filter(x => s.countries.includes('*') || s.countries.includes(x.country)).slice(0, 3);
    const spot = mine.find(x => x.country === country) || { name: '', country };
    const own = { ar: 'ar' }[languagesOf(country)[1]] ? null : local.find(t => languagesOf(country).includes(t.lang));
    const host = siteOf(s, country);
    return {
      id: s.id, name: s.name, mode: s.mode, country: s.countries.includes('*') ? '' : country,
      open: boardTitles(titles, 6).flatMap(title => (mine.length > 0 ? mine : [spot]).map(x => searchLink(s.id, { title, city: x.name, country: x.country }) || fillUrl(s.url, { title, city: x.name, country: x.country }))).filter((u, i, all) => all.indexOf(u) === i),
      search: [...main, ...(own ? [own.text] : [])].map(t => `site:${host} "${t}" ${spot.name || countryName(country)}`),
      ...(s.why ? { why: s.why } : {}), ...(s.read ? { read: s.read } : {})
    };
  });

  // Web searches, the most fruitful kind first, so that a long list can be cut at its end.
  const latin = terms.filter(t => /^[\p{Script=Latin}\s'-]+$/u.test(t));
  const phrase = words => (words.length > 1 ? `(${words.map(w => `"${w}"`).join(' OR ')})` : `"${words[0]}"`);
  // "operations director" beside "operations manager"; a longer title that contains the wanted one is found anyway.
  const named = title => phrase([title, ...latin.filter(t => !fold(t).includes(fold(title)) && !main.includes(t) && fold(t).split(' ').some(w => w.length > 4 && fold(title).includes(w))).slice(0, 2)]);
  // With several titles one search asks for all of them.
  const wanted = main.length > 1 ? phrase(mainTitles(titles, 6)) : named(main[0]);
  const onSites = list => `(${list.map(h => `site:${h}`).join(' OR ')})`;
  const closedIn = country => [...new Set(sources.filter(s => s.mode === 'browser' && !s.fields && (s.countries.includes('*') || s.countries.includes(country))).sort((x, y) => rank(x, [country]) - rank(y, [country])).map(s => siteOf(s, country)))];
  const here = spots.slice(0, 4).map(spot => ({ ...spot, place: spot.name || countryName(spot.country), closed: closedIn(spot.country) }));
  const each = make => main.flatMap(title => here.map(spot => make(title, spot)));
  const inLocal = make => here.flatMap(spot => languagesOf(spot.country).filter(l => l !== 'en').flatMap(lang => {
    let name = spot.place;
    if (!spot.name) name = countryName(spot.country, lang);
    else if (lang === 'ar') name = ARABIC_CITY[spot.name] || cityNames(spot.name, spot.country).find(n => /^[\u0621-\u064a ]+$/.test(n)) || spot.place;
    const words = localTitles(widened, lang, 5);
    return words.length > 0 ? [make(words, name, lang, spot)] : [];
  }));
  const general = [
    ...each((title, { place }) => `"${title}" jobs ${place}`),
    ...(places.remote ? main.map(title => `"${title}" remote jobs ${remoteArea(places.countries)}`) : []),
    ...inLocal((words, name, lang) => `${JOB_WORD[lang] || ''} ${phrase(words)} ${name}`.trim()),
    ...here.map(({ place, closed }) => `${wanted} ${place} ${onSites(closed.slice(0, 4))}`),
    ...inLocal((words, name, lang, { closed }) => `${phrase(words)} ${name} ${onSites(closed.slice(0, 4))}`),
    ...here.map(({ place }) => `${wanted} ${place} ${onSites(['zohorecruit.com', 'careers-page.com', 'apply.workable.com', 'jobs.smartrecruiters.com', 'teamtailor.com', 'job-boards.greenhouse.io', 'jobs.lever.co', 'jobs.ashbyhq.com'])}`),
    ...here.map(({ place }) => `${wanted} ${place} ${onSites(['myworkdayjobs.com', 'oraclecloud.com', 'successfactors.eu', 'successfactors.com', 'icims.com', 'taleo.net', 'avature.net', 'keka.com'])}`),
    ...here.map(({ place, closed }) => (closed.length > 4 ? `${wanted} ${place} ${onSites(closed.slice(4, 8))}` : ''))
  ].filter(Boolean);

  const everyone = employersFor(ctx);
  const listed = everyone.filter(e => e.ats !== 'successfactors');
  const own = new Set(ownBoards.map(e => `${e.ats}:${e.slug}`));
  const employers = [...ownBoards.map(e => ({ tier: 1, ...e })), ...listed.filter(e => !own.has(`${e.ats}:${e.slug}`))];
  const readBySystem = new Set(employers.map(e => String(e.slug).split('/')[0]));
  const checkedSites = catalogue.careerSites.filter(s => s.countries.some(c => places.countries.includes(c)) && !readBySystem.has(s.host));
  const siteHosts = new Set(checkedSites.map(s => s.host));
  const careerSites = [...checkedSites, ...everyone.filter(e => e.ats === 'successfactors' && !siteHosts.has(e.slug)).map(e => ({ host: e.slug, company: e.company, countries: e.hiresIn }))];
  const covered = new Set([...careerSites, ...employers].map(s => fold(s.company || '')));
  const { KsaCountryPack } = require('./ksa-pack');
  const byHand = [
    ...(places.countries.includes('SA') ? KsaCountryPack.getWatchlist().filter(e => e.provider === 'manual').map(e => ({ company: e.name, url: e.careersUrl })) : []),
    ...catalogue.careerPagesByHand.filter(e => e.countries.some(c => places.countries.includes(c))).map(({ company, url }) => ({ company, url }))
  ].filter(e => !covered.has(fold(e.company)));

  const plan = {
    titles, also: list(also), terms, local: Object.fromEntries(languages.filter(l => l !== 'en').map(l => [l, localTitles(widened, l, 5)])), languages, fields, level: prefs.level ? levelOf(prefs.level) : null,
    countries: places.countries.map(code => ({ code, name: countryName(code) })), cities: places.cities, remote: places.remote, remoteOnly: places.remoteOnly,
    notUnderstood: { places: places.unknown, titles: widened.unknown },
    refuses: list(prefs.refuses), excludedCompanies: list(prefs.excludedCompanies),
    api: [...sources.filter(s => s.mode === 'api').map(s => ({ id: s.id, name: s.name, searches: SEARCHES[s.id].queries(ctx).length })).filter(s => s.searches > 0),
      { id: 'employers', name: 'Employer job boards', searches: employers.length + careerSites.length }],
    web: assisted.filter(s => s.mode === 'web'), browser: assisted.filter(s => s.mode === 'browser'),
    generalSearches: [...new Set(general)].slice(0, MOST_SEARCHES), careerPagesByHand: byHand
  };
  plan.key = crypto.createHash('sha256').update(JSON.stringify([plan.titles, plan.also, plan.countries, plan.cities, plan.remote, plan.remoteOnly, plan.level])).digest('hex').slice(0, 12);
  Object.defineProperty(plan, 'internal', { value: { ctx, widened, employers, careerSites, leftOut: everyone.leftOut }, enumerable: false });
  return plan;
}

module.exports = { readPreferences, buildPlan, employersFor };
