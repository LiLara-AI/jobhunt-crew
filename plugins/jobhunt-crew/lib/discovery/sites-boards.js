'use strict';

/**
 * JobHunt Crew — More job boards and agencies
 *
 * Boards and recruitment agencies whose public pages a program may read, checked together with their
 * robots.txt and terms on 2027-01-02 (rules in data/job-sources.json). They join the searches in sources.js.
 *
 * @module lib/discovery/sites-boards
 */

const { fold } = require('./places');
const { boardTitles, mainTitles } = require('./titles');

// The Gulf office covers the whole region.
const MICHAEL_PAGE = {
  AE: 'ae', SA: 'ae', QA: 'ae', KW: 'ae', BH: 'ae', OM: 'ae', GB: 'co.uk', DE: 'de', FR: 'fr', ES: 'es', IT: 'it', NL: 'nl', BE: 'be', CH: 'ch', AT: 'at', PL: 'pl', PT: 'pt', SE: 'se', IE: 'ie', TR: 'com.tr',
  US: 'com', CA: 'ca', BR: 'com.br', MX: 'com.mx', CO: 'com.co', AR: 'com.ar', AU: 'com.au', IN: 'co.in', SG: 'com.sg', HK: 'com.hk', MY: 'com.my', JP: 'co.jp', TH: 'co.th', ID: 'co.id', VN: 'com.vn', TW: 'com.tw', PH: 'com.ph'
};
const RANDSTAD = { CA: 'ca/en', IT: 'it/it', BE: 'be/nl', IN: 'in/en', AU: 'com.au/en', HU: 'hu/hu', CH: 'ch/de', GR: 'gr/el', SE: 'se/sv', RO: 'ro/ro', DK: 'dk/da', LU: 'lu/fr', TR: 'com.tr/tr' };
// Agencies that list every open advert in a sitemap. The place stands in the advert, which is read where the title fits.
const GULF = ['SA', 'AE', 'QA', 'KW', 'BH', 'OM'];
const AGENCIES = [
  ['Charterhouse', 'https://www.charterhouseme.ae/job/sitemap.xml', GULF],
  ['ManpowerGroup Middle East', 'https://www.manpowergroup.ae/job/sitemap.xml', GULF],
  ['Airswift', 'https://www.airswift.com/sitemap.xml', [...GULF, 'EG', 'IQ', 'GB', 'US', 'CA', 'AU', 'NO', 'NL', 'SG', 'MY', 'ID', 'IN', 'BR', 'MX', 'GY', 'NG', 'KZ']],
  ['Brunel', 'https://www.brunel.net/en/sitemap-jobs.xml', [...GULF, 'GB', 'US', 'CA', 'AU', 'SG', 'MY', 'TH', 'IN', 'KR', 'JP', 'NL', 'BE', 'DE']],
  ['Macdonald & Company', 'https://www.macdonaldandcompany.com/matador-job-listings-sitemap.xml', [...GULF, 'GB', 'IE', 'US', 'DE', 'HK', 'SG', 'AU']]
];
const slugOf = words => fold(words).replace(/ /g, '-');

module.exports = ({ page, job, text, join, decode, countryName, xmlLinks, readAdvertPage }) => {
  /** A list page, or nothing where the site has no page for these words. */
  const pageOrNone = url => page(url).catch(err => { if (err.statusCode === 404 || err.statusCode === 410) return ''; throw err; });

  const SEARCHES = {
    michaelpage: {
      name: 'Michael Page (recruitment agency)',
      workers: 2,
      queries: ctx => {
        const latin = ctx.terms.filter(t => /^[\p{Script=Latin}\d\s&/.'-]+$/u.test(t)).slice(0, 8).map(slugOf);
        const cities = ctx.cities.filter(c => MICHAEL_PAGE[c.country] === 'ae').map(c => slugOf(c.name));
        const sites = new Map(ctx.countries.filter(c => MICHAEL_PAGE[c]).map(c => [MICHAEL_PAGE[c], c]));
        return [...sites].flatMap(([site, country]) => [...new Set([...latin, ...(site === 'ae' ? cities : [])])].map(words => ({ site, country, words })));
      },
      async read({ site, country, words, from = 0 }) {
        const html = await pageOrNone(`https://www.michaelpage.${site}/jobs/${words}${from ? `?page=${from}` : ''}`);
        const total = Number(((html.match(/no-of-jobs"><span>([\d.,]+)/) || [])[1] || '0').replace(/\D/g, ''));
        const jobs = html.split('class="job-tile').slice(1).map(block => {
          const link = block.match(/<h3><a href="([^"]+)"[^>]*>([^<]+)/) || [];
          const url = `https://www.michaelpage.${site}${link[1]}`;
          const city = text((block.match(/class="job-location">([\s\S]{0,300}?)<\/div>/) || [])[1]);
          return link[1] ? job('michaelpage', { title: decode(link[2]), company: 'Michael Page', location: site === 'ae' ? city : join(city, countryName(country)), url, id: url.split('/ref/')[1], description: (block.split('class="job-summary"')[1] || '').replace(/^>/, '').split('<div class="job-links"')[0], cut: true, more: { page: url } }) : null;
        }).filter(Boolean);
        return { jobs, total: Math.max(0, total - from * 30), next: (from + 1) * 30 < total && from < 4 ? { site, country, words, from: from + 1 } : null };
      }
    },

    // Publishes its job pages for assistants (llms.txt, Content-Signal in robots.txt) and shows the newest 30 of a search.
    mansbk: {
      name: 'Mansbk (jobs in Saudi Arabia)',
      workers: 1,
      queries: ctx => {
        if (!ctx.countries.includes('SA')) return [];
        // It slows down whoever asks a lot: one search for each kind of work, in the wording employers use.
        const isArabic = t => /\p{Script=Arabic}/u.test(t);
        const asked = [...boardTitles(ctx.terms.filter(t => !isArabic(t)), 9), ...mainTitles(ctx.terms.filter(isArabic), 3)];
        const cities = ctx.cities.filter(c => c.country === 'SA').map(c => c.name);
        return asked.flatMap(words => (cities.length > 0 && cities.length < 4 ? cities : ['']).map(city => ({ words, city })));
      },
      async read({ words, city = '' }) {
        const html = await page(`https://mansbkjobs.com/jobs?q=${encodeURIComponent(words)}${city ? `&city=${encodeURIComponent(city.toLowerCase())}` : ''}&lang=en`);
        const jobs = html.split('<a class="card jcard').slice(1).map(block => {
          const path = (block.match(/href="(\/jobs\/view\/([a-z0-9]+)-[^"?]*)/) || []);
          const [company, place] = [...(block.split('class="jjob-meta"')[1] || '').split('</div>')[0].matchAll(/<bdi>([^<]*)<\/bdi>/g)].map(m => decode(m[1]));
          // The pay on the card is the site's own estimate, not the employer's word.
          return path[1] ? job('mansbk', { title: decode((block.match(/<h3[^>]*>([^<]*)/) || [])[1] || ''), company: company || '', location: join(place, 'Saudi Arabia'), url: `https://mansbkjobs.com${path[1]}`, id: path[2], postedAt: (block.match(/datetime="(\d{4}-\d\d-\d\d)/) || [])[1], more: { page: `https://mansbkjobs.com${path[1]}?lang=en` } }) : null;
        }).filter(Boolean);
        return { jobs, total: jobs.length };
      }
    },

    nadia: {
      name: 'Nadia Global (recruitment agency)',
      queries: ctx => (ctx.countries.some(c => ['AE', 'SA', 'QA', 'KW', 'BH', 'OM'].includes(c)) ? [{}] : []),
      async read() {
        const jobs = (await page('https://www.nadia-me.com/search-jobs')).split('search-job-scroll-tmb').slice(1).map(block => {
          const url = (block.match(/https:\/\/www\.nadia-me\.com\/job\/details\/\d+/) || [])[0];
          const title = decode((block.match(/<h5>([^<]+)/) || [])[1] || '');
          const at = text((block.match(/location\.svg"[^>]*>\s*<\/label>([^<]*)/) || [])[1]).split(/\s*\/\s*/).filter(p => p && p !== 'GCC').reverse();
          return url && title ? job('nadia', { title: title.replace(/[\s/–-]*(?:\bID\b)?[\s–-]*\d{4,}\s*$/i, ''), company: 'Nadia Global', location: join(...at), url, id: url.split('/').pop(), more: { api: 'nadia', url } }) : null;
        }).filter(Boolean);
        return { jobs, total: jobs.length };
      }
    },

    randstad: {
      name: 'Randstad (recruitment agency)',
      queries: ctx => ctx.countries.filter(c => RANDSTAD[c]).flatMap(country => (country === 'IT' ? ['', '-2'] : ['']).map(part => ({ country, part }))),
      async read({ country, part = '' }) {
        const [site, language] = RANDSTAD[country].split('/');
        // ".../jobs/relationship-manager_bengaluru-city_7d736de9-..."
        const jobs = xmlLinks(await page(`https://www.randstad.${site}/sitemaps/jobs/${language}/sitemap-jobdetails${part}.xml`, { accept: 'application/xml' })).map(url => {
          const [title, city, id] = decodeURIComponent(url).split('/').filter(Boolean).pop().split('_');
          return id ? job('randstad', { title: title.replace(/-/g, ' '), company: 'Randstad', location: join(city.replace(/-/g, ' '), countryName(country)), country, url, id, more: { page: url, rough: true } }) : null;
        }).filter(Boolean);
        return { jobs, total: jobs.length };
      }
    },

    agencies: {
      name: 'Agencies with their own job site (Charterhouse, Airswift, Brunel, Macdonald & Company)',
      workers: 3,
      queries: ctx => AGENCIES.filter(([, , where]) => where.some(c => ctx.countries.includes(c))).map(([agency]) => ({ agency })),
      async read({ agency }) {
        const map = AGENCIES.find(a => a[0] === agency)[1];
        const jobs = xmlLinks(await page(map, { accept: 'application/xml' })).filter(u => /^https:\/\/[^/]+\/(?:en\/)?jobs?\/[^/]{6,}\/?$/.test(u)).map(url => {
          const words = decodeURIComponent(url).split('/').filter(Boolean).pop().replace(/-+/g, ' ');
          return job('agencies', { title: words.replace(/(?: [cp]r)? \d{4,}$/, ''), company: agency, url, id: (words.match(/\d{4,}$/) || [])[0], more: { api: 'agencies', url, rough: true } });
        });
        return { jobs, total: jobs.length };
      }
    }
  };

  const DETAILS = {
    // The sitemaps keep adverts that were filled: such a page carries no job posting any more, or a deadline that has passed.
    agencies: async ({ url }) => {
      const got = await readAdvertPage(url).catch(err => { if (/shows no description/.test(err.message)) return {}; throw err; });
      if (!got.title || (got.deadlineAt && Date.parse(got.deadlineAt) < Date.now() - 86400000)) throw Object.assign(new Error('the advert is closed'), { gone: true });
      return got;
    },
    nadia: async ({ url }) => ({ description: ((await page(url)).split('class="job-details-listing"')[1] || '').replace(/^>/, '').split(/<script\b|<footer\b/)[0] })
  };

  return { SEARCHES, DETAILS };
};
