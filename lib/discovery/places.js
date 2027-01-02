'use strict';

/**
 * JobHunt Crew — Places
 *
 * Turns free text such as "Köln, NRW", "الرياض" or "Remote - EMEA" into countries,
 * cities and a remote flag, offline. An unknown place stays unknown: callers show it
 * as "check", never as "no".
 *
 * @module lib/discovery/places
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { normalizeArabicText } = require('../guardrails/dedup');

function fold(text) {
  return normalizeArabicText(String(text || '').toLowerCase()
    .replace(/ß/g, 'ss').replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/ı/g, 'i').replace(/æ/g, 'ae')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim();
}

function readPacked(name) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'data', name))).toString('utf8'));
}

const US_STATES = 'AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' ');
const US_STATE_NAMES = 'alabama alaska arizona arkansas california colorado connecticut delaware florida hawaii idaho illinois indiana iowa kansas kentucky louisiana maine maryland massachusetts michigan minnesota mississippi missouri montana nebraska nevada ohio oklahoma oregon pennsylvania tennessee texas utah vermont virginia washington wisconsin wyoming'.split(' ')
  .concat(['new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'rhode island', 'south carolina', 'south dakota', 'west virginia', 'washington dc']);
const CA_PROVINCES = 'ON QC BC AB MB SK NS NB NL PE'.split(' ');
const CA_PROVINCE_NAMES = ['ontario', 'quebec', 'british columbia', 'alberta', 'manitoba', 'saskatchewan', 'nova scotia', 'new brunswick'];

// Everyday names that the standard country list does not carry.
const COUNTRY_ALIASES = {
  usa: 'US', us: 'US', 'united states of america': 'US', america: 'US', uk: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'northern ireland': 'GB', britain: 'GB', 'great britain': 'GB',
  uae: 'AE', emirates: 'AE', ksa: 'SA', saudi: 'SA', holland: 'NL', czechia: 'CZ', 'czech republic': 'CZ', turkey: 'TR', turkiye: 'TR', korea: 'KR', 'south korea': 'KR', russia: 'RU',
  'ivory coast': 'CI', vietnam: 'VN', 'viet nam': 'VN', 'hong kong': 'HK', macau: 'MO', palestine: 'PS', syria: 'SY', 'republic of ireland': 'IE', drc: 'CD', bosnia: 'BA', macedonia: 'MK',
  'السعوديه': 'SA', 'الامارات': 'AE', deutschland: 'DE', osterreich: 'AT', schweiz: 'CH', suisse: 'CH', espana: 'ES', italia: 'IT', polska: 'PL', brasil: 'BR', nederland: 'NL', sverige: 'SE', norge: 'NO', danmark: 'DK', suomi: 'FI'
};

const EU = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' ');
const GCC = 'SA AE QA KW BH OM'.split(' ');
const REGIONS = {
  eu: EU, 'european union': EU, eea: [...EU, 'NO', 'IS', 'LI'], europe: [...EU, 'GB', 'CH', 'NO', 'IS', 'RS', 'UA', 'BA', 'ME', 'MK', 'AL', 'MD'], dach: ['DE', 'AT', 'CH'],
  nordics: ['SE', 'NO', 'DK', 'FI', 'IS'], benelux: ['BE', 'NL', 'LU'], gcc: GCC, gulf: GCC, 'الخليج': GCC,
  mena: [...GCC, 'EG', 'JO', 'LB', 'IQ', 'MA', 'TN', 'DZ', 'LY'], 'middle east': [...GCC, 'EG', 'JO', 'LB', 'IQ', 'TR', 'IL'],
  latam: ['MX', 'BR', 'AR', 'CO', 'CL', 'PE', 'UY', 'EC', 'CR', 'PA', 'BO', 'PY', 'GT', 'DO', 'VE'], 'latin america': ['MX', 'BR', 'AR', 'CO', 'CL', 'PE', 'UY', 'EC', 'CR', 'PA', 'BO', 'PY', 'GT', 'DO', 'VE'],
  'north america': ['US', 'CA'], apac: ['AU', 'NZ', 'SG', 'MY', 'PH', 'ID', 'TH', 'VN', 'HK', 'TW', 'KR', 'JP', 'IN'], africa: ['EG', 'MA', 'TN', 'DZ', 'NG', 'KE', 'GH', 'ZA', 'ET', 'TZ', 'UG', 'RW', 'SN', 'CI']
};
REGIONS.emea = [...new Set([...REGIONS.europe, ...REGIONS.mena, ...REGIONS.africa])];

/** Countries an employer with remote posts usually hires across together with these ones. */
function neighboursOf(countries) {
  return new Set(['europe', 'mena', 'latam', 'north america', 'apac', 'africa'].filter(r => countries.some(c => REGIONS[r].includes(c))).flatMap(r => REGIONS[r]));
}

// Main job-advert languages per country; English is added everywhere.
const LANGUAGES = {
  ar: [...GCC, 'EG', 'JO', 'LB', 'IQ', 'SY', 'YE', 'PS', 'LY', 'SD', 'MA', 'DZ', 'TN'], de: ['DE', 'AT', 'CH', 'LU'], fr: ['FR', 'BE', 'CH', 'LU', 'MA', 'TN', 'DZ', 'SN', 'CI', 'CM', 'CA'],
  es: ['ES', 'MX', 'AR', 'CO', 'CL', 'PE', 'UY', 'EC', 'CR', 'PA', 'BO', 'PY', 'GT', 'DO', 'VE', 'HN', 'NI', 'SV'], it: ['IT', 'CH'], nl: ['NL', 'BE'], pt: ['PT', 'BR', 'AO', 'MZ'],
  pl: ['PL'], sv: ['SE'], da: ['DK'], no: ['NO'], fi: ['FI'], cs: ['CZ'], ro: ['RO', 'MD'], el: ['GR', 'CY'], hu: ['HU']
};

let index = null;
function loadIndex() {
  if (index) return index;
  const data = readPacked('cities.json.gz');
  const byName = new Map(); // folded name -> [{cc, region, city}], largest city first
  for (const [cc, region, city, names, lat, lon] of data.cities) {
    const entry = { cc, region, city, lat, lon };
    for (const name of names.split('|')) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(entry);
    }
  }
  const countries = new Map(Object.entries(COUNTRY_ALIASES));
  const codes = [...new Set(data.cities.map(c => c[0]))];
  for (const lang of ['en', ...Object.keys(LANGUAGES)]) {
    const names = new Intl.DisplayNames([lang], { type: 'region' });
    for (const cc of codes) {
      const key = fold(names.of(cc));
      if (key && !countries.has(key)) countries.set(key, cc);
    }
  }
  index = { byName, countries, codes: new Set(codes), nuts: data.nuts, nutsAt: data.nutsAt };
  return index;
}

function countryName(cc, lang = 'en') {
  try { return new Intl.DisplayNames([lang], { type: 'region' }).of(cc); } catch (_) { return cc; }
}

/** "Germany", "DE", "ألمانيا" -> "DE"; anything else -> null. */
function countryCode(text) {
  const raw = String(text || '').trim();
  const { countries, codes } = loadIndex();
  const key = fold(raw);
  if (countries.has(key)) return countries.get(key);
  return /^[A-Za-z]{2}$/.test(raw) && codes.has(raw.toUpperCase()) ? raw.toUpperCase() : null;
}

function languagesOf(cc) {
  return ['en', ...Object.keys(LANGUAGES).filter(l => LANGUAGES[l].includes(cc))];
}

/** All spellings known for a city, folded; the city as typed when it is not listed. */
function cityNames(city, cc = null) {
  const key = fold(city);
  const hit = (loadIndex().byName.get(key) || []).find(c => !cc || c.cc === cc);
  if (!hit) return [key];
  const names = [];
  for (const [name, list] of index.byName) if (list.some(c => c.cc === hit.cc && c.city === hit.city && c.region === hit.region)) names.push(name);
  return names;
}

const REMOTE_RE = /\bremote\b|work from home|\bwfh\b|home ?office|\bhome[ -]based\b|telecommut|t[ée]l[ée]travail|teletrabajo|\bremoto\b|عن بعد|anywhere|worldwide/i;
const HYBRID_RE = /\bhybrid|hybride|h[íi]brido|هجين/i;

// Adverts often name only the district. City names in small letters, as the index holds them.
const DISTRICTS = new Map(Object.entries({
  'EG cairo': 'heliopolis, masr el gedida, misr al jadidah, مصر الجديده, nasr city, مدينه نصر, نصر, maadi, el maadi, al maadi, المعادي, zamalek, الزمالك, al marj, el marg, المرج, shubra, شبرا, ain shams, عين شمس, mokattam, المقطم, sheraton almatar, شيراتون, fifth settlement, 5th settlement, tagamoa, التجمع الخامس, التجمع, القاهره الجديده, rehab city, الرحاب, madinaty, مدينتي, katameya, القطاميه, downtown cairo, وسط البلد, abbasia, العباسيه, حلوان, الزيتون, garden city',
  'EG giza': 'sheikh zayed, sheikh zayed city, el sheikh zayed, الشيخ زايد, 6 october, 6th october, 6 of october, ٦ اكتوبر, 6 اكتوبر, السادس من اكتوبر, اكتوبر, dokki, الدقي, mohandessin, mohandeseen, المهندسين, agouza, العجوزه, haram, الهرم, faisal, فيصل, smart village, القريه الذكيه, imbaba, امبابه',
  'SA riyadh': 'olaya, al olaya, العليا, malaz, al malaz, الملز, kafd, king abdullah financial district, hittin, حطين, al yasmin, الياسمين, al sulay, السلي, al sahafah, الصحافه, al muruj, المروج, qiddiya, القديه',
  'AE dubai': 'jebel ali, جبل علي, difc, jlt, jumeirah lakes towers, business bay, الخليج التجاري, al quoz, القوز, deira, ديره, bur dubai, بر دبي, dubai marina, jafza, dubai silicon oasis, al barsha, البرشاء, dubai south, dubai internet city, dubai media city',
  'AE abu dhabi': 'mussafah, مصفح, al reem island, yas island, جزيره ياس, khalifa city, مدينه خليفه, masdar city'
}).flatMap(([place, names]) => names.split(', ').map(n => [fold(n), { cc: place.slice(0, 2), city: place.slice(3) }])));

const ADMIN_AREA_RE = /\b(?:province|region|governorate|county|state|district|emirate)\b/;

/**
 * @param {string} text - location as the source wrote it
 * @returns {{countries: string[], cities: string[], spots: object[], remote: boolean, hybrid: boolean, anywhere: boolean}}
 */
function resolvePlace(text) {
  const raw = String(text || '');
  const { byName, countries: countryIndex, codes } = loadIndex();
  const countries = new Set();
  const cities = new Set();
  const spots = [];
  const remote = REMOTE_RE.test(raw);
  const pending = [];

  // Every separator ends a part, so "Berlin / Munich", "SA - Riyadh" and "Porto or Lisbon" all work. A capital "OR" is Oregon.
  for (const part of raw.split(/[,;،؛/|()\n•]| [-–—] |[-–—]{2,}| (?:or|ou|oder|أو|او) /)) {
    const token = part.trim();
    // "مدينة نصر" is "Nasr City", not Madinah.
    const key = fold(token.replace(REMOTE_RE, ' ').replace(HYBRID_RE, ' ')).replace(/^مدينه (?=[\p{L}\p{N}])/u, '');
    if (!key) continue;
    if (countryIndex.has(key)) { countries.add(countryIndex.get(key)); continue; }
    if (REGIONS[key]) { REGIONS[key].forEach(c => countries.add(c)); continue; }
    if (/^[A-Z]{2}$/.test(token)) { pending.push({ code: token }); continue; }
    if (US_STATE_NAMES.includes(key) && key !== 'washington' && key !== 'new york') { countries.add('US'); continue; }
    if (CA_PROVINCE_NAMES.includes(key)) { countries.add('CA'); continue; }
    pending.push({ key });
  }

  for (const p of pending.filter(x => x.key)) {
    // Try the whole part, then ever shorter runs of words ("Greater Berlin Area", "Riyadh Region", "Karlsruhe 76131").
    const words = p.key.split(' ').slice(0, 8);
    let hits = null;
    for (let size = words.length; size >= 1 && !hits; size--) {
      for (let at = 0; at + size <= words.length && !hits; at++) {
        const run = words.slice(at, at + size).join(' ');
        if (run.length < 3 && run !== 'us' && run !== 'uk') continue;
        if (countryIndex.has(run)) { countries.add(countryIndex.get(run)); hits = []; }
        else if (REGIONS[run]) { REGIONS[run].forEach(c => countries.add(c)); hits = []; }
        // "Porto" is also an old name of Bordeaux: the city that is called so today comes first.
        // A district stands for its city. Another town of that name counts when its country is named.
        else if (DISTRICTS.has(run)) hits = [...(byName.get(DISTRICTS.get(run).city) || []).filter(c => c.cc === DISTRICTS.get(run).cc).slice(0, 1), ...(byName.get(run) || [])];
        else if (byName.has(run) && (size === words.length || run.length >= 4)) hits = byName.get(run).slice().sort((a, b) => Number(fold(b.city) === run) - Number(fold(a.city) === run));
      }
    }
    p.hits = hits || [];
  }

  const codeParts = pending.filter(x => x.code).map(x => x.code);
  for (const code of codeParts) {
    const cityInUs = pending.some(p => p.hits && p.hits.some(h => h.cc === 'US' && h.region === code));
    const open = countries.size === 0;
    if (US_STATES.includes(code) && (countries.has('US') || (open && (cityInUs || !codes.has(code))))) countries.add('US');
    else if (CA_PROVINCES.includes(code) && (countries.has('CA') || (open && !codes.has(code)) || (open && pending.some(p => p.hits && p.hits.some(h => h.cc === 'CA'))))) countries.add('CA');
    else if (codes.has(code) && !US_STATES.includes(code) && !CA_PROVINCES.includes(code)) countries.add(code);
    else if (codes.has(code) && open) countries.add(code);
  }

  for (const p of pending) {
    if (!p.hits || p.hits.length === 0) continue;
    // A named country settles which Birmingham is meant; otherwise the largest city wins.
    const hit = p.hits.find(h => countries.has(h.cc) && (h.cc !== 'US' || codeParts.length === 0 || codeParts.includes(h.region))) ||
      p.hits.find(h => countries.has(h.cc)) || (countries.size === 0 || codeParts.length === 0 ? p.hits[0] : null);
    if (!hit) continue;
    if (countries.size > 0 && !countries.has(hit.cc)) continue;
    if (cities.size > 0 && ADMIN_AREA_RE.test(p.key)) continue; // 'Jeddah, Makkah Province' is Jeddah
    cities.add(hit.city);
    spots.push(hit);
    p.country = hit.cc;
  }
  if (countries.size === 0) for (const p of pending) if (p.country) countries.add(p.country);

  return {
    countries: [...countries], cities: [...cities], spots, remote, hybrid: HYBRID_RE.test(raw),
    anywhere: remote && countries.size === 0
  };
}

/** Straight-line kilometres between two cities of the index. */
function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.round(Math.sqrt(x * x + y * y) * 6371);
}

/** EU statistical regions: the public employment network files jobs under these codes. */
function nutsName(code) {
  return loadIndex().nuts[String(code || '').toUpperCase()] || '';
}

/** Kilometres from a city to the middle of a district, or null when its position is not known. */
function kmToNuts(city, code) {
  const at = loadIndex().nutsAt[String(code || '').toUpperCase()];
  return at ? distanceKm(city, { lat: at[0], lon: at[1] }) : null;
}

/** Districts of the same country whose middle is within this distance of a city. */
function nutsWithin(city, cc, km) {
  return Object.keys(loadIndex().nutsAt).filter(code => code.startsWith(cc === 'GR' ? 'EL' : cc) && kmToNuts(city, code) <= km);
}

/** Districts a city belongs to: Munich -> DE212, DE21H by name, Lyon -> FRK26 (Rhône) by position. */
function nutsForCity(city, cc) {
  const names = cityNames(city, cc);
  const spot = (loadIndex().byName.get(fold(city)) || []).find(c => c.cc === cc);
  const own = [];
  let nearest = null;
  for (const [code, name] of Object.entries(index.nuts)) {
    if (!code.startsWith(cc === 'GR' ? 'EL' : cc)) continue;
    const km = spot ? kmToNuts(spot, code) : null;
    // The town of Vienne is near Lyon, the district of Vienne is not.
    if ((km === null || km <= 100) && names.some(n => n.length > 3 && ` ${fold(name)} `.includes(` ${n} `))) own.push(code);
    if (km !== null && km <= 60 && (!nearest || km < nearest.km)) nearest = { code, km };
  }
  return own.length > 0 || !nearest ? own : [nearest.code];
}

module.exports = { fold, readPacked, countryName, countryCode, languagesOf, cityNames, resolvePlace, distanceKm, nutsName, nutsForCity, nutsWithin, kmToNuts, neighboursOf, REGIONS };
