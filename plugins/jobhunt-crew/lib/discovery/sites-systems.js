'use strict';

/**
 * JobHunt Crew — More career systems
 *
 * One reader for each system that opens many employers at once. Every list read here is the public
 * page or feed the employer shows to any visitor, checked together with its robots.txt on 2027-01-02.
 * sources.js hands in its own tools and adds these readers to the employer boards.
 *
 * @module lib/discovery/sites-systems
 */

const SMALL = 150; // openings one visit may page through; above that the user's country or titles are asked for

/** The JSON value that starts at `from`, without reading the rest of the page. */
function jsonAt(text, from) {
  const open = text[from];
  if (open !== '{' && open !== '[') return null;
  let depth = 0;
  let quoted = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '\\') i++; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) { try { return JSON.parse(text.slice(from, i + 1)); } catch (_) { return null; } }
  }
  return null;
}
const jsonAfter = (text, marker) => { const at = text.indexOf(marker); return at < 0 ? null : jsonAt(text, text.slice(at + marker.length, at + marker.length + 20).search(/[{[]/) + at + marker.length); };

/** "Dec 20, 2026" and "11-Sep-2026" as 2026-12-20. */
const isoDay = words => { const t = words ? Date.parse(`${words} UTC`) : NaN; return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10); };

/** The advert inside a Phenom page, whose visible text starts with a hidden "this job has been filled". */
function phenomAdvert(html) {
  const at = html.indexOf('"jobDetail":{"status"');
  const j = at < 0 ? null : ((jsonAt(html, at + 12) || {}).data || {}).job;
  return j && j.description ? { title: j.title, company: j.companyName || '', location: [j.city, j.state, j.country].filter(Boolean).join(', '), postedAt: j.postedDate, description: j.description } : null;
}

module.exports = ({ request, page, job, text, join, enc, decode, countryName, resolvePlace, readAdvertPage }) => {
  const namesOf = countries => countries.map(c => countryName(c));
  const json = async url => JSON.parse(await page(url, { accept: 'application/json' }));
  const unique = rows => [...new Map(rows.map(j => [j.url, j])).values()];

  const BOARDS = {
    // The whole list, with the adverts, stands inside the careers page.
    zoho: async (slug, company) => {
      const [host, name = 'Careers'] = slug.split('/');
      const html = await page(`https://${host}/jobs/${name}`);
      const end = html.indexOf('" id="jobs"');
      if (end < 0) throw new Error('the careers page shows no list');
      return JSON.parse(decode(html.slice(html.lastIndexOf('value="', end) + 7, end))).filter(j => j.Publish !== false).map(j => job('zoho', {
        title: j.Posting_Title || j.Job_Opening_Name, company, location: join(j.Remote_Job ? 'Remote' : '', j.City, j.State, j.Country), url: `https://${host}/jobs/${name}/${j.id}`, id: j.id,
        postedAt: j.Date_Opened, description: join(j.Job_Description, j.Required_Skills && `Skills: ${j.Required_Skills}`, j.Work_Experience && `Experience: ${j.Work_Experience}`).replace(/, (?=Skills:|Experience:)/g, '\n'), workMode: j.Remote_Job ? 'remote' : ''
      }));
    },

    smartrecruiters: async (slug, company, { countries = [] } = {}) => {
      const rows = [];
      for (const country of countries.length > 0 ? countries : ['']) for (let offset = 0; offset < 500; offset += 100) {
        const data = await request(`https://api.smartrecruiters.com/v1/companies/${enc(slug)}/postings?limit=100&offset=${offset}${country ? `&country=${country.toLowerCase()}` : ''}`);
        rows.push(...(data.content || []));
        if (offset + 100 >= (data.totalFound || 0)) break;
      }
      return rows.map(j => {
        const at = j.location || {};
        const cc = String(at.country || '').toUpperCase();
        const url = `https://jobs.smartrecruiters.com/${slug}/${j.id}`;
        return job('smartrecruiters', { title: j.name, company: (j.company && j.company.name) || company, location: join(at.city, at.region, cc && countryName(cc)), country: cc, url, id: j.id, postedAt: j.releasedDate, workMode: at.remote ? 'remote' : at.hybrid ? 'hybrid' : '', more: { page: url } });
      });
    },

    phenom: async (slug, company, { countries = [], terms = [] } = {}) => {
      const rows = [];
      const ask = async (words, pages) => {
        let total = 0;
        for (let n = 0; n < pages && (n === 0 || n * 10 < total); n++) {
          const found = jsonAfter(await page(`https://${slug}/search-results?keywords=${enc(words)}${n ? `&from=${n * 10}&s=1` : ''}`), '"eagerLoadRefineSearch":') || {};
          total = found.totalHits || 0;
          for (const j of (found.data || {}).jobs || []) {
            const url = `https://${slug}/job/${enc(j.jobId || j.reqId)}`;
            rows.push(job('phenom', { title: j.title, company, location: [...new Set([join(j.city, j.state, j.country), ...(j.isMultiLocation ? j.multi_location || [] : [])])].slice(0, 6).join(' / '), url, id: j.reqId, postedAt: j.postedDate, description: j.descriptionTeaser, cut: true, more: { page: url } }));
          }
        }
        return total;
      };
      for (const name of countries.length > 0 ? namesOf(countries) : ['']) {
        if (await ask(name, 1) <= SMALL / 2) await ask(name, 8);
        else for (const term of terms.slice(0, 4)) await ask(`${term} ${name}`.trim(), 2);
      }
      return unique(rows);
    },

    // A large group is asked for the places of its own filter that lie in the user's countries.
    taleo: async (slug, company, { countries = [] } = {}) => {
      const [host, section] = slug.split('/');
      const portal = ((await page(`https://${host}/careersection/${section}/jobsearch.ftl?lang=en`)).match(/portal=(\d+)/) || [])[1];
      if (!portal) throw new Error('the careers page shows no list');
      const rows = [];
      let first = null;
      const ask = async (places, pages) => {
        let total = 0;
        for (let pageNo = 1; pageNo <= pages && (pageNo === 1 || (pageNo - 1) * 25 < total); pageNo++) {
          const choice = id => ({ id, selectedValues: id === 'LOCATION' ? places : [] });
          const data = await request(`https://${host}/careersection/rest/jobboard/searchjobs?lang=en&portal=${portal}`, {
            headers: { tz: 'GMT+00:00', tzname: 'UTC' },
            body: {
              multilineEnabled: false, sortingSelection: { sortBySelectionParam: '3', ascendingSortingOrder: 'false' }, fieldData: { fields: { KEYWORD: '', LOCATION: '' }, valid: true },
              filterSelectionParam: { searchFilterSelections: ['POSTING_DATE', 'LOCATION', 'JOB_FIELD'].map(choice) }, advancedSearchFiltersSelectionParam: { searchFilterSelections: [] }, pageNo
            }
          });
          total = (data.pagingData || {}).totalCount || 0;
          first = first || data;
          for (const j of data.requisitionList || []) {
            const column = j.column || [];
            const places = (j.locationsColumns || []).flatMap(i => { try { return JSON.parse(column[i]); } catch (_) { return [column[i]]; } }).filter(Boolean);
            rows.push(job('taleo', {
              title: column[0], company, location: places.map(p => String(p).split('-').filter(x => !/^\s*(?:all|international)\s*$/i.test(x)).reverse().join(', ')).slice(0, 6).join(' / '), url: `https://${host}/careersection/${section}/jobdetail.ftl?job=${enc(j.contestNo)}&lang=en`, id: j.contestNo,
              postedAt: isoDay(column.find((c, i) => i > 0 && /^[A-Z][a-z]{2,8} \d{1,2}, 20\d\d$/.test(c))), more: { api: 'taleo', host, section, id: j.contestNo }
            }));
          }
        }
        return total;
      };
      if (await ask([], 1) <= SMALL || countries.length === 0) { await ask([], 6); return unique(rows); }
      const here = ((first.facetResults || []).find(f => f.id === 'LOCATION') || {}).facetValueResults || [];
      const mine = here.filter(f => countries.includes(resolvePlace(f.text).countries[0])).map(f => f.id);
      if (mine.length > 0) rows.length = 0;
      await ask(mine, 12);
      return unique(rows);
    },

    avature: async (slug, company, { countries = [] } = {}) => {
      const rows = [];
      const ask = async (words, pages) => {
        const list = `https://${slug}/SearchJobs${words ? `/${enc(words)}` : ''}`;
        const read = html => {
          for (const block of html.split(/<article\b/).slice(1)) {
            const link = block.match(/<a\b[^>]*href="([^"]*(?:Job|Folder|Project|Pipeline)Detail[^"]*)"[^>]*>([^<]+)/);
            if (!link) continue;
            const parts = text((block.split(/__subtitle[^>]*>/)[1] || '').split(/<div\b|<\/div>/)[0].replace(/<\/span>/g, '\n')).split(/[\n•·]/).map(p => p.trim()).filter(p => p.length > 1);
            const places = parts.filter(p => resolvePlace(p).countries.length > 0);
            const url = decode(link[1]).replace(/\?.*$/, m => (/jobId=/.test(m) ? m : ''));
            rows.push(job('avature', { title: decode(link[2]), company, location: join(...places.slice(0, 3)), url, id: (url.match(/(\d+)\/?$/) || [])[1], postedAt: isoDay(parts.find(p => /^\d{1,2}-[A-Z][a-z]{2}-20\d\d$/.test(p))), more: { api: 'avature', url, rough: places.length === 0 } }));
          }
        };
        const html = await page(list);
        read(html);
        const total = Number(((html.match(/\bof\s+([\d,]+)\+?\s+results/) || [])[1] || '0').replace(/,/g, ''));
        const pager = html.match(/[?;&](\w+)RecordsPerPage=(\d+)&(?:amp;)?\w+Offset=/);
        const size = pager ? Number(pager[2]) : 0;
        const count = size ? Math.min(pages, Math.ceil(total / size)) : 1;
        // Asked together, sent one after the other by the pace of this site.
        (await Promise.all(Array.from({ length: count - 1 }, (_, i) => page(`${list}/?${pager[1]}RecordsPerPage=${size}&${pager[1]}Offset=${(i + 1) * size}`)))).forEach(read);
        return total;
      };
      const all = await ask('', 1);
      const begin = rows.splice(0);
      if (all > 60) for (const name of namesOf(countries)) await ask(name, 12);
      // Some sites search the titles only, where no country stands.
      if (rows.length === 0) { rows.push(...begin); await ask('', all <= SMALL * 2 ? 26 : 10); }
      return unique(rows);
    },

    eightfold: async (slug, company, { countries = [], terms = [] } = {}) => {
      const home = decode(await page(`https://${slug}/careers`).catch(err => { if (err.statusCode === 404 && err.body) return err.body; throw err; }));
      const domain = (home.match(/"domain":\s*"([\w.-]+)"/) || [])[1];
      if (!domain) throw new Error('the careers page shows no list');
      const newer = home.includes('"pcsxConfig"');
      const rows = [];
      const ask = async (place, query, pages) => {
        let total = 0;
        for (let n = 0; n < pages && (n === 0 || n * 10 < total); n++) {
          const words = `domain=${domain}&query=${enc(query)}&location=${enc(place)}&start=${n * 10}`;
          const data = newer ? (await json(`https://${slug}/api/pcsx/search?${words}`)).data || {} : await json(`https://${slug}/api/apply/v2/jobs?${words}&num=10`);
          total = data.count || 0;
          for (const j of data.positions || []) {
            // The older pages answer a program with an error, so their adverts are opened by a person.
            rows.push(job('eightfold', { title: j.name, company, location: (j.locations || [j.location]).filter(Boolean).slice(0, 6).join(' / '), url: j.canonicalPositionUrl || `https://${slug}/careers/job/${j.id}`, id: j.displayJobId || j.display_job_id, postedAt: j.postedTs || j.t_create, workMode: { remote: 'remote', hybrid: 'hybrid', onsite: 'onsite' }[j.workLocationOption || j.work_location_option], ...(newer ? { more: { api: 'eightfold', host: slug, domain, id: j.id } } : {}) }));
          }
        }
        return total;
      };
      for (const name of countries.length > 0 ? namesOf(countries) : ['']) {
        if (await ask(name, '', 1) <= SMALL) await ask(name, '', 15);
        else for (const term of terms.slice(0, 4)) await ask(name, term, 3);
      }
      return unique(rows);
    },

    breezy: async (slug, company) => (await request(`https://${slug}.breezy.hr/json`)).map(j => {
      const at = j.location || {};
      return job('breezy', { title: j.name, company: (j.company && j.company.name) || company, location: join(at.is_remote ? 'Remote' : '', typeof at.city === 'string' ? at.city : at.city && at.city.name, at.name, at.country && at.country.name), url: j.url, id: j.friendly_id || j.id, postedAt: j.published_date, workMode: at.is_remote ? 'remote' : '', more: { page: j.url } });
    }),

    jazzhr: async (slug, company) => (await page(`https://${slug}.applytojob.com/apply`)).split('<li class="list-group-item">').slice(1).map(block => {
      const link = block.match(/<a href="([^"]+)"[^>]*>([^<]+)/) || [];
      const url = String(link[1] || '').replace(/^http:/, 'https:');
      return job('jazzhr', { title: decode(link[2] || ''), company, location: text((block.match(/fa-map-marker["']><\/i>([^<]*)/) || [])[1]), url, id: url.split('/apply/')[1]?.split('/')[0], more: { page: url } });
    }).filter(j => j.title),

    recruiterflow: async (slug, company) => {
      const list = jsonAfter(await page(`https://recruiterflow.com/${slug}/jobs`), 'window.jobsList =');
      if (!list) throw new Error('the careers page shows no list');
      return unique((list.department || Object.values(list)[0] || []).flatMap(([, jobs]) => jobs || []).map(j => {
        const url = `https://recruiterflow.com/${slug}/jobs/${j.job_id}`;
        return job('recruiterflow', { title: j.job_name, company, location: j.details, url, id: j.job_id, postedAt: j.last_opened, workMode: /remote/i.test(j.remote_type || '') ? 'remote' : '', more: { page: url } });
      }));
    },

    trakstar: async (slug, company) => (await page(`https://${slug}.hire.trakstar.com/`)).split('js-careers-page-job-list-item').slice(1).map(block => {
      const path = (block.match(/href="(\/jobs\/\w+\/?)"/) || [])[1];
      const url = `https://${slug}.hire.trakstar.com${path}`;
      const part = name => text((block.match(new RegExp(`${name}[^>]*>([^<]*)`)) || [])[1]);
      return path ? job('trakstar', { title: part('js-job-list-opening-name'), company, location: join(part('meta-job-location-city'), part('meta-job-location-state'), part('meta-job-location-country')), url, id: path.split('/')[2], more: { api: 'trakstar', url } }) : null;
    }).filter(j => j && j.title)
  };

  const DETAILS = {
    // The advert travels as one escaped line: "...!|!!*!%3Cp%3EText%3C/p%3E!|!...", a colon inside it as "%5C:".
    taleo: async ({ host, section, id }) => {
      const html = await page(`https://${host}/careersection/${section}/jobdetail.ftl?job=${enc(id)}&lang=en`);
      const parts = ((html.match(/id="initialHistory" value="([^"]*)"/) || [])[1] || '').split('!|!').filter(p => p.startsWith('!*!'));
      return { description: decode([...new Set(parts)].map(p => p.slice(3).replace(/%5C:/g, ':').replace(/(?:%[0-9a-f]{2})+/gi, m => { try { return decodeURIComponent(m); } catch (_) { return ' '; } }).replace(/ style="[^"]*"/g, '')).join('\n')) };
    },
    avature: async ({ url }) => {
      const got = await readAdvertPage(url);
      const at = got.location || (got.description.match(/(?:^|\n)(?:Work )?Location\s*:?\s*([^\n]{3,80})/) || [])[1] || '';
      return { description: got.description, postedAt: got.postedAt, location: at.replace(/-/g, ', ') };
    },
    eightfold: async ({ host, domain, id }) => ({ description: ((await json(`https://${host}/api/pcsx/position_details?position_id=${id}&domain=${domain}&hl=en`)).data || {}).jobDescription }),
    trakstar: async ({ url }) => ({ description: ((await page(url)).split(/class="jobdesci?r?iption"[^>]*>/)[1] || '').split(/<form\b|<footer\b|class="col-md-3/)[0] })
  };

  return { BOARDS, DETAILS };
};
module.exports.jsonAfter = jsonAfter;
module.exports.phenomAdvert = phenomAdvert;
