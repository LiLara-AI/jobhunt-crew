'use strict';

/**
 * JobHunt Crew — the other roads to a job
 *
 * Boards that turn programs away are reached through the user's browser, their alert mails, a data
 * service they hold a key for, or the results of another tool. Each road ends in the same place:
 * rows for importJobs. The command line and the tool server both call run() here.
 *
 * @module lib/discovery/roads
 */

const fs = require('fs');
const path = require('path');

/** Roads that work from the saved preferences; the others need none. */
const NEEDS_PLAN = new Set(['boards', 'alert_setup', 'search_services', 'connector_searches']);
const ROADS = ['boards', 'page_script', 'read_page', 'alert_setup', 'alert_searches', 'read_alerts', 'services', 'search_services', 'read_results', 'connector_searches'];

const pagesFile = workspace => path.join(workspace, '.crew', 'search', 'pages.json');
const restFile = workspace => path.join(workspace, '.crew', 'search', 'services-rest.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

/** Which result pages were read in this search, so that the next step can name what is left. */
function rememberPages(workspace, plan, urls) {
  const file = pagesFile(workspace);
  const fresh = freshPages(workspace, plan);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ key: plan ? plan.key : '', read: { ...fresh, ...Object.fromEntries(urls.map(u => [u, new Date().toISOString()])) } }));
}

/** A page read more than two days ago does not count: the board has new adverts by then. */
function freshPages(workspace, plan) {
  try {
    const kept = readJson(pagesFile(workspace));
    if (kept.key !== (plan ? plan.key : '')) return {};
    return Object.fromEntries(Object.entries(kept.read).filter(([, at]) => Date.now() - Date.parse(at) < 2 * 86400000));
  } catch { return {}; }
}
const pagesRead = (workspace, plan) => Object.keys(freshPages(workspace, plan));

/** The page script's answer, { url, title, html | snapshot | text }, or a list of either. */
function readPages(given) {
  const { readBoardPage } = require('./board-pages');
  const asObject = value => { if (typeof value !== 'string') return value; try { return JSON.parse(value); } catch { return { text: value }; } };
  const first = asObject(given);
  // A list of pages, and not one page's JSON-LD, which is a list too.
  const isPage = p => p && typeof p === 'object' && ['cards', 'html', 'snapshot', 'text', 'json'].some(k => k in p);
  const pages = Array.isArray(first) && first.map(asObject).some(isPage) ? first.map(asObject) : [first];
  const read = pages.map(page => readBoardPage(isPage(page) && !Array.isArray(page.cards) ? page : { json: page }));
  return {
    pages: read.map(({ rows, ...about }, i) => ({ url: (pages[i] && pages[i].url) || '', ...about })),
    searched: [...new Set(read.filter(r => r.searched).map(r => r.board))],
    jobs: read.flatMap(r => r.rows)
  };
}

/**
 * @param {string} workspace
 * @param {string} road one of ROADS
 * @param {object} args days, pages, board, page, file, mails, files, since, tool, columns, only, more, save
 * @param {object|null} plan saved preferences, when there are any
 */
async function run(workspace, road, args = {}, plan = null) {
  if (NEEDS_PLAN.has(road) && !plan) throw new Error('Save a job title and a place first');

  /** With save, the rows go straight to the saved jobs, and the answer is what became of them. */
  const finish = async ({ jobs, searched = [], ...about }) => {
    if (!args.save) return { ...about, searched, jobs };
    const saved = await require('./search').importJobs(workspace, jobs, plan, searched, { onlySearched: true });
    return { ...about, searched, read: jobs.length, ...saved };
  };

  switch (road) {
    case 'boards':
      return { boards: require('./board-pages').boardLinks(plan, { days: Number(args.days) || 0, pages: Number(args.pages) || 3 }) };
    case 'page_script':
      return { script: require('./board-pages').pageScript(String(args.board || ''), plan) };
    case 'read_page': {
      const given = args.file ? readJson(args.file) : args.page;
      if (!given) throw new Error('Give the page: what the page script handed back, or { url, title, html | snapshot | text }');
      const answer = readPages(given);
      if (args.save) rememberPages(workspace, plan, answer.pages.filter(p => p.searched && p.url).map(p => p.url));
      return finish(answer);
    }
    case 'alert_setup':
      return require('./alert-emails').alertSetup(plan);
    case 'alert_searches':
      return require('./alert-emails').alertSearches({ since: args.since });
    case 'read_alerts': {
      const mail = require('./alert-emails');
      const files = [].concat(args.files || args.file || []);
      if (!args.mails && files.length === 0) throw new Error('Give the mails, or files of them (.eml, .html, .txt, or a folder)');
      const { boards, ...read } = args.mails ? mail.readAlertEmails([].concat(args.mails)) : mail.readAlertFiles(files);
      // A mail holds a few new adverts of a board. It is no search of that board.
      const { searched, ...out } = await finish(read);
      return { ...out, boards };
    }
    case 'services': {
      const all = require('./job-services').services({ plan });
      return { services: all.services, leftOut: all.leftOut };
    }
    case 'search_services': {
      const file = restFile(workspace);
      const rest = args.more && fs.existsSync(file) ? readJson(file) : undefined;
      if (args.more && !rest) return { note: 'Nothing is left from the last run', added: [] };
      const only = typeof args.only === 'string' ? args.only.split(',').map(s => s.trim()) : args.only;
      const found = await require('./job-services').searchServices(plan, { workspaceDir: workspace, rest, only });
      if (found.reports.length > 0) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (Object.keys(found.rest).length > 0) fs.writeFileSync(file, JSON.stringify(found.rest)); else fs.rmSync(file, { force: true });
      }
      const { rows, searched, reports, noKey } = found;
      // These answers cost the user's allowance, so they are always saved.
      const saved = await require('./search').importJobs(workspace, rows, plan, searched, { onlySearched: true });
      return { reports, noKey, more: Object.keys(found.rest).length > 0, searched, read: rows.length, ...saved };
    }
    case 'read_results': {
      const given = args.file || args.results;
      // On the command line: "title=Kennung;link=Adresse".
      const columns = typeof args.columns === 'string' ? Object.fromEntries(args.columns.split(';').map(p => p.split('=').map(s => s.trim())).filter(p => p.length === 2)) : args.columns;
      if (!given) throw new Error('Give the results: a file, or the answer as it came');
      const { rows, ...about } = require('./outside-results').readOutsideResults(given, { tool: args.tool, columns });
      return finish({ ...about, jobs: rows });
    }
    case 'connector_searches':
      return require('./connectors').connectorQueries(plan);
    default:
      throw new Error(`Unknown action "${road}"`);
  }
}

module.exports = { ROADS, run, readPages, pagesRead };
