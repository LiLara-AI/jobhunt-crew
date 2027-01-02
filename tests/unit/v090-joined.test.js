'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROADS, run } = require('../../lib/discovery/roads');
const { buildPlan } = require('../../lib/discovery/search-plan');
const { normalizeJobUrl } = require('../../lib/guardrails/dedup');

const repo = path.resolve(__dirname, '../..');
const USER = {
  candidate: { name: 'Sami Example' },
  preferences: { titles: ['Operations Manager'], countries: ['Saudi Arabia'], cities: ['Riyadh'], workModes: ['onsite'] }
};
function inWorkspace(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-roads-'));
  fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(USER));
  const done = () => fs.rmSync(ws, { recursive: true, force: true });
  return Promise.resolve(fn(ws)).finally(done);
}
const plan = () => buildPlan({ titles: ['Operations Manager'], countries: ['Saudi Arabia'], cities: ['Riyadh'] });
const posting = (n, company) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Operations Manager', url: `https://www.bayt.com/en/saudi-arabia/jobs/operations-manager-${n}/`, hiringOrganization: { name: company }, jobLocation: { address: { addressLocality: 'Riyadh', addressCountry: 'SA' } }, description: `Lead daily operations at ${company}. `.repeat(20) })}</script>`;
const crew = (ws, ...args) => execFileSync(process.execPath, [path.join(repo, 'bin', 'crew.js'), ...args, '--workspace', ws], { encoding: 'utf8' });

test('a page from the browser ends in the saved jobs, and a second reading adds nothing', () => inWorkspace(async ws => {
  const page = { url: 'https://www.bayt.com/en/saudi-arabia/jobs/operations-manager-7000001/', html: `<title>Operations Manager</title>${posting(7000001, 'Blue Rides')}` };
  const first = await run(ws, 'read_page', { page: [page], save: true }, plan());
  assert.equal(first.added.length, 1, JSON.stringify(first));
  assert.equal(first.pages.length, 1);
  const again = await run(ws, 'read_page', { page, save: true }, plan());
  assert.equal(again.added.length, 0);
  assert.equal(again.duplicates, 1);
}));

test('one job from a mail does not make its board count as searched', () => inWorkspace(async ws => {
  const html = '<table><tr><td><a href="https://www.linkedin.com/comm/jobs/view/4000000001/?trk=x">Operations Manager</a></td></tr><tr><td>Blue Rides &middot; Riyadh, Saudi Arabia</td></tr></table>';
  const out = await run(ws, 'read_alerts', { mails: [{ from: 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', subject: 'Operations Manager: 1 new job', html }], save: true }, plan());
  assert.equal(out.added.length, 1, JSON.stringify(out));
  const { readCoverage } = require('../../lib/discovery/search');
  const report = readCoverage(ws, plan());
  assert.ok(!(report.searched || []).some(s => s.id === 'linkedin'));
}));

test('the results of another tool are saved from the command line, and the same commands exist for the tool server', () => inWorkspace(ws => {
  const file = path.join(ws, 'jobs.csv');
  fs.writeFileSync(file, 'site,job_url,title,company,location,description\nindeed,https://sa.indeed.com/viewjob?jk=abc1,Operations Manager,Blue Rides,"Riyadh, Saudi Arabia",Lead daily operations\n');
  const out = JSON.parse(crew(ws, 'discover', 'read-results', '--file', file, '--tool', 'JobSpy', '--save', '--json'));
  assert.equal(out.added.length, 1, JSON.stringify(out));
  const links = JSON.parse(crew(ws, 'discover', 'boards', '--json'));
  for (const id of ['google', 'bayt', 'gulftalent', 'naukrigulf', 'linkedin', 'indeed']) assert.ok(links.boards.some(b => b.board === id && b.links.length > 0), id);
  assert.match(crew(ws, 'discover', 'page-script', '--board', 'bayt'), /cards/);
  const { McpServer } = require('../../lib/mcp/server');
  const tools = new McpServer({ workspaceDir: ws }).tools;
  const actions = tools.get('crew_discover_sweep').inputSchema.properties.action.enum;
  for (const road of ROADS) assert.ok(actions.includes(road), road);
}));

test('a text handed to the tool server is never taken for a file on the disk', () => inWorkspace(async ws => {
  const outside = path.join(os.tmpdir(), `crew-outside-${process.pid}.json`);
  fs.writeFileSync(outside, JSON.stringify([{ title: 'Secret', company: 'X', url: 'https://x.example/1' }]));
  try {
    const { McpServer } = require('../../lib/mcp/server');
    const out = await new McpServer({ workspaceDir: ws }).discoverByAction({ action: 'read_results', results: outside }).catch(e => ({ error: e.message, jobs: [] }));
    assert.equal(out.jobs.length, 0);
  } finally { fs.rmSync(outside, { force: true }); }
}));

test('a counting link keeps the address it carries', () => {
  assert.equal(normalizeJobUrl('https://click.mail.example/?sid=AbC123&u=9'), 'https://click.mail.example/?sid=AbC123&u=9');
  assert.equal(normalizeJobUrl('https://jobs.example.com/1?sid=AbC123'), 'https://jobs.example.com/1');
});

test('every page the job search points to stands beside it, in the sources and in the plugin', () => {
  for (const root of ['skills', 'plugins/jobhunt-crew/skills']) {
    const folder = path.join(repo, root, 'find-jobs');
    const text = fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8');
    for (const page of ['boards.md', 'alerts.md', 'services.md']) {
      assert.ok(text.includes(`\`${page}\``), `SKILL.md points to ${page}`);
      assert.ok(fs.existsSync(path.join(folder, page)), `${root}/${page}`);
    }
  }
});

test('the page script remembers itself and hands over each advert once', () => {
  const vm = require('vm');
  const { pageScript, parseHtml, readBoardPage } = require('../../lib/discovery/board-pages');
  const card = n => `<li data-js-job><h2><a href="/en/saudi-arabia/jobs/operations-manager-700000${n}/">Operations Manager ${n}</a></h2><div>Blue Rides ${n}</div><div>Riyadh, Saudi Arabia</div><div>2 days ago</div></li>`;
  const sessionStorage = {};
  const open = (html, script) => vm.runInNewContext(script, { document: Object.assign(parseHtml(`<title>Jobs</title><ul>${html}</ul>`), { title: 'Jobs' }), sessionStorage, location: { href: 'https://www.bayt.com/en/saudi-arabia/jobs/x-jobs/', hostname: 'www.bayt.com' } });
  const first = readBoardPage({ json: open(card(1) + card(2), pageScript('bayt')) });
  assert.equal(first.rows.length, 2);
  const second = readBoardPage({ json: open(card(2) + card(3), sessionStorage.crewRead) });
  assert.deepEqual([second.rows.length, second.known, second.shown, second.searched], [1, 1, 2, true]);
  const third = readBoardPage({ json: open(card(3) + card(1), sessionStorage.crewRead) });
  assert.deepEqual([third.kind, third.rows.length, third.searched], ['list', 0, true], 'a page of known adverts was still searched');
});

test('several wanted titles are all asked for, each kind of work before any twice', () => {
  const { mainTitles, localTitles, widenTitles } = require('../../lib/discovery/titles');
  const titles = ['Director of Customer Experience', 'Head of Customer Experience', 'VP Customer Experience', 'Director of Operations', 'Head of Operations', 'Head of Fleet Operations', 'Country Manager'];
  assert.deepEqual(mainTitles(titles, 3), ['Director of Customer Experience', 'Director of Operations', 'Country Manager']);
  assert.deepEqual(mainTitles(['B', 'A'], 3), ['B', 'A']);
  const arabic = localTitles(widenTitles(titles, ['en', 'ar']), 'ar', 5);
  assert.ok(arabic.some(t => t.includes('عمليات')) && arabic.some(t => t.includes('عملاء')), arabic.join(', '));
  assert.ok(!arabic.some(t => t.includes('مشرف')), 'no supervisor posts for a director');
});

test('a title that names the wanted job outright is not taken for another one read across it', () => {
  const { widenTitles, matchTitle } = require('../../lib/discovery/titles');
  const mine = widenTitles(['Head of Operations', 'General Manager'], ['en', 'ar']);
  const fit = title => matchTitle(title, mine).fit;
  assert.equal(fit('Rental Operations Manager'), 'yes');
  assert.match(matchTitle('Operations Manager - F&B', mine).why, /F&B/);
  for (const t of ['Managing Director', 'Regional Director', 'مدير عام', 'General Manager - Manufacturing']) assert.equal(fit(t), 'check', t);
  assert.equal(fit('Spa Manager'), 'no');
  assert.equal(matchTitle('Managing Director', widenTitles(['Operations Manager'], ['en'])).fit, 'no', 'only for someone who asked for such posts');
});

test('one of several asked backgrounds is enough, and a supervisor post is a second choice for a director', () => {
  const { bestFirst } = require('../../lib/discovery/best-first');
  return inWorkspace(ws => {
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify({ ...USER,
      employers: [{ id: 'e1', name: 'Blue Rides', title: 'Head of Operations', startDate: '2012-01', isCurrent: true }],
      claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Led operations and customer care for a team of 60.' }],
      preferences: { ...USER.preferences, titles: ['Head of Operations'] } }));
    const text = line => `Requirements\n- ${line}\n${'We run a growing service company with friendly teams in many places. '.repeat(8)}`;
    const row = (id, title, line) => ({ id, title, company: id, location: 'Riyadh, Saudi Arabia', country: 'SA', url: `https://example.com/${id}`, fit: 'yes', descriptionStatus: 'full', description: text(line) });
    const out = bestFirst(ws, [
      row('open', 'Head of Operations', 'Minimum 10 years of experience in contact centers, operations, insurance, or digital services'),
      row('hotel', 'Head of Operations', 'Minimum 10 years of hospitality experience'),
      row('step', 'Operations Supervisor', 'Excel')
    ]);
    assert.deepEqual(out.strong.map(j => j.id), ['open']);
    assert.deepEqual(out.look.map(j => j.id).sort(), ['hotel', 'step']);
    assert.match(out.look.find(j => j.id === 'step').doubt, /step below/);
  });
});

test('a board that looks for the very words is asked the way employers write', () => {
  const { boardTitles } = require('../../lib/discovery/titles');
  assert.deepEqual(boardTitles(['Director of Operations', 'VP Operations', 'Head of Customer Experience']).slice(0, 6), ['Operations Manager', 'Customer Experience Manager', 'Operations Director', 'Customer Experience Director', 'Head of Operations', 'Head of Customer Experience']);
  for (const own of ['Managing Director', 'Head Nurse', 'Senior Accountant', 'Head of Science', 'Medical Director']) assert.deepEqual(boardTitles([own]), [own]);
});

test('coverage names the boards still to be read in a browser, search by search', () => inWorkspace(async ws => {
  const { readCoverage } = require('../../lib/discovery/search');
  const before = readCoverage(ws, plan()).notSearched.readInBrowser;
  const bayt = before.find(b => b.id === 'bayt');
  assert.ok(before.some(b => b.id === 'google') && bayt.left.length >= 1);
  assert.ok(!before.some(b => ['linkedin', 'indeed'].includes(b.id)), 'boards behind a login or a check are the user\'s');
  await run(ws, 'read_page', { page: { url: bayt.left[0], html: `<title>Jobs</title>${posting(7000002, 'Blue Rides')}${posting(7000003, 'Green Rides')}` }, save: true }, plan());
  const after = readCoverage(ws, plan()).notSearched.readInBrowser.find(b => b.id === 'bayt');
  assert.equal(after ? after.left.length : 0, bayt.left.length - 1);
  assert.deepEqual(readCoverage(ws, buildPlan({ titles: ['Operations Manager'], workModes: ['remote'] })).notSearched.readInBrowser, []);
}));

test('with the plan the page script hands over the wanted work in full and the rest as bare titles', () => {
  const vm = require('vm');
  const { pageScript, parseHtml, readBoardPage } = require('../../lib/discovery/board-pages');
  const card = (n, title) => `<li><h2><a href="/en/saudi-arabia/jobs/x-700000${n}/">${title}</a></h2><div>Blue Rides</div><div>Riyadh, Saudi Arabia</div><div>2 days ago</div></li>`;
  const html = `<title>Jobs</title><ul>${card(1, 'Operations Manager')}${card(2, 'مدير أول للعمليات')}${card(3, 'Spa Manager')}</ul>`;
  const answer = vm.runInNewContext(pageScript('bayt', plan()), { document: Object.assign(parseHtml(html), { title: 'Jobs' }), sessionStorage: {}, location: { href: 'https://www.bayt.com/en/saudi-arabia/jobs/x-jobs/', hostname: 'www.bayt.com' } });
  assert.deepEqual([...answer.others], ['Spa Manager']);
  const page = readBoardPage({ json: answer });
  assert.deepEqual([page.rows.length, page.otherWork, page.shown, page.searched], [2, 1, 3, true]);
});

test('a search counts as read when the board rewrote its address', () => {
  const { boardsToRead } = require('../../lib/discovery/board-pages');
  const link = boardsToRead(plan()).find(b => b.id === 'gulftalent').left[0];
  const u = new URL(link);
  const rewritten = `https://www.gulftalent.com/jobs/search?category=&${[...u.searchParams].reverse().map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}&seniority=`;
  assert.ok(!boardsToRead(plan(), [rewritten]).some(b => b.id === 'gulftalent' && b.left.includes(link)));
  assert.ok(boardsToRead(plan(), ['https://www.gulftalent.com/jobs/search']).some(b => b.left.includes(link)));
});

test('years in the country are counted from where the jobs were, and a known product answers for its kind', () => {
  const { judgeJob, readPerson } = require('../../lib/discovery/job-judge');
  const me = readPerson({ dossier: { candidate: { name: 'Mona Example', location: 'Jeddah, Saudi Arabia' }, skills: ['FATOORA', 'Excel'],
    employers: [{ id: 'e1', name: 'Blue Foods', title: 'Senior Accountant', location: 'Jeddah, Saudi Arabia', startDate: '2018-01', isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Closed the books of three entities each month and filed VAT through FATOORA.' }] }, preferences: { titles: ['Finance Manager'], countries: ['Saudi Arabia'] } });
  const r = judgeJob({ title: 'Finance Manager', location: 'Jeddah, Saudi Arabia', description: 'Requirements\n- Minimum 4–5 years gained hands-on inside the Kingdom of Saudi Arabia\n- Strong SOCPA-endorsed IFRS reporting\n- Strong hands-on command of ZATCA e-invoicing' }, me);
  const said = r.gaps.join(' ');
  assert.ok(r.fits.some(f => /4\+ years in Saudi Arabia/.test(f)), r.fits.join(' | '));
  assert.doesNotMatch(said, /SOCPA|ZATCA|does not show this kind/);
});

test('short words, accents and the user\'s own title are wanted work too', () => {
  const vm = require('vm');
  const { pageScript, parseHtml } = require('../../lib/discovery/board-pages');
  const run1 = (wanted, country, shown) => {
    const p = buildPlan({ titles: [wanted], countries: [country] });
    const html = `<title>Jobs</title><ul>${[...shown, 'Spa Therapist'].map((t, i) => `<li><h2><a href="/en/saudi-arabia/jobs/x-700000${i}/">${t}</a></h2><div>Blue Rides</div><div>Riyadh, Saudi Arabia</div><div>2 days ago</div></li>`).join('')}</ul>`;
    return [...vm.runInNewContext(pageScript('bayt', p), { document: Object.assign(parseHtml(html), { title: 'Jobs' }), sessionStorage: {}, location: { href: 'https://www.bayt.com/en/saudi-arabia/jobs/x-jobs/', hostname: 'www.bayt.com' } }).others];
  };
  for (const [wanted, country, ...shown] of [['HR Manager', 'Saudi Arabia', 'HR Manager', 'Senior HR Officer'], ['QA Engineer', 'Egypt', 'QA Engineer'], ['UX Designer', 'Germany', 'UX Designer'], ['Verkäufer', 'Germany', 'Verkäufer (m/w/d)'], ['Électricien', 'France', 'Électricien F/H'], ['Inżynier', 'Poland', 'Inżynier budowy'], ['محاسب أول', 'Egypt', 'محاسب أوّل']]) {
    assert.deepEqual(run1(wanted, country, shown), ['Spa Therapist'], wanted);
  }
});

test('every country and city gets its turn on the boards, and a page read days ago is read again', () => inWorkspace(async ws => {
  const { boardsToRead } = require('../../lib/discovery/board-pages');
  const three = buildPlan({ titles: ['Accountant', 'Auditor', 'Financial Analyst', 'Finance Manager'], countries: ['Saudi Arabia', 'United Arab Emirates', 'Egypt'] });
  const bayt = boardsToRead(three).find(b => b.id === 'bayt').left.join(' ');
  for (const place of ['saudi-arabia', 'uae', 'egypt']) assert.match(bayt, new RegExp(place));
  const tanqeeb = boardsToRead(three).find(b => b.id === 'tanqeeb').left;
  const saudi = tanqeeb.filter(u => u.includes('saudi.'));
  assert.ok(boardsToRead(three, saudi).find(b => b.id === 'tanqeeb').left.some(u => u.includes('egypt.')));
  const many = buildPlan({ titles: ['Accountant'], countries: ['Saudi Arabia'], cities: ['Riyadh', 'Jeddah', 'Dammam', 'Khobar', 'Mecca', 'Medina'] });
  assert.match(boardsToRead(many).find(b => b.id === 'bayt').left[0], /saudi-arabia\/jobs\/accountant-jobs\/$/, 'many cities: the whole country');

  const { pagesRead } = require('../../lib/discovery/roads');
  const link = boardsToRead(plan()).find(b => b.id === 'bayt').left[0];
  await run(ws, 'read_page', { page: { url: link, html: `<title>Jobs</title>${posting(7000004, 'Blue Rides')}${posting(7000005, 'Green Rides')}` }, save: true }, plan());
  const file = path.join(ws, '.crew', 'search', 'pages.json');
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
  kept.read['https://www.bayt.com/en/old/'] = new Date(Date.now() - 50 * 3600000).toISOString();
  fs.writeFileSync(file, JSON.stringify(kept));
  assert.deepEqual(pagesRead(ws, plan()), [link]);
}));

test('where the post is says nothing about where the years were', () => {
  const { judgeJob, readPerson } = require('../../lib/discovery/job-judge');
  const me = readPerson({ dossier: { candidate: { name: 'Mona Example', location: 'Riyadh, Saudi Arabia' }, skills: ['Accounting'], claims: [],
    employers: [{ id: 'e1', name: 'Blue Foods', title: 'Accountant', location: 'Riyadh, Saudi Arabia', startDate: '2025-01', isCurrent: true }, { id: 'e2', name: 'Nile Foods', title: 'Accountant', location: 'Cairo, Egypt', startDate: '2016-01', endDate: '2024-12' }] }, preferences: { titles: ['Accountant'], countries: ['Saudi Arabia'] } });
  for (const line of ['5 years of experience. You will work in Saudi Arabia', "8+ years' experience in accounting, role based in Saudi Arabia"]) {
    const r = judgeJob({ title: 'Accountant', location: 'Riyadh, Saudi Arabia', description: `Requirements\n- ${line}` }, me);
    assert.doesNotMatch([...r.gaps, ...r.fits].join(' '), /years in Saudi Arabia/, line);
  }
});

test('an Arabic profile answers an English advert, and its titles reach boards that read English alone', () => {
  const { judgeJob, readPerson } = require('../../lib/discovery/job-judge');
  const { englishTitle } = require('../../lib/discovery/titles');
  const { boardsToRead } = require('../../lib/discovery/board-pages');
  const preferences = { titles: ['محاسب أول', 'رئيس حسابات'], countries: ['EG'], cities: ['Cairo'], languages: [{ name: 'Arabic', level: 'لغتي الأم' }, { name: 'English', level: 'جيد جدا' }] };
  const me = readPerson({ dossier: { candidate: { name: 'منى مثال', location: 'القاهرة' }, skills: ['SAP'],
    employers: [{ id: 'e1', name: 'شركة المثال', title: 'محاسبة', location: 'القاهرة', startDate: '2020-01', isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'إعداد إقرارات ضريبة القيمة المضافة وتسويات البنوك' }] }, preferences });
  const r = judgeJob({ title: 'Senior Accountant', location: 'Cairo, Egypt', description: 'Requirements\n- 3+ years of accounting experience\n- Strong knowledge of VAT and bank reconciliations\n- Very good command of English' }, me);
  assert.equal(r.verdict, 'apply', r.gaps.join(' '));
  assert.deepEqual(r.gaps, []);
  for (const [ar, en] of [['محاسب أول', 'Senior Accountant'], ['رئيس حسابات', 'Chief Accountant'], ['مدير مبيعات', 'Sales Manager'], ['مدير عمليات', 'Operations Manager']]) assert.equal(englishTitle(ar), en);
  const p = buildPlan(preferences);
  assert.deepEqual(p.notUnderstood.titles, []);
  assert.ok(!p.terms.some(t => /engineer/i.test(t)), p.terms.join(', '));
  assert.match(boardsToRead(p).find(b => b.id === 'gulftalent').left.join(' '), /Senior%20Accountant.*Chief%20Accountant/);
});

test('a district stands for its city, and a town of the same name for its own country', () => {
  const { resolvePlace } = require('../../lib/discovery/places');
  for (const [text, cc, city] of [['Heliopolis', 'EG', 'Cairo'], ['Sheikh Zayed', 'EG', 'Giza'], ['مدينة ٦ أكتوبر', 'EG', 'Giza'], ['مدينة نصر', 'EG', 'Cairo'], ['Jebel Ali Free Zone', 'AE', 'Dubai'], ['Al Marj, Libya', 'LY', 'Al Marj'], ['المدينة المنورة', 'SA', 'Madinah']]) {
    const r = resolvePlace(text);
    assert.deepEqual([r.countries, r.cities], [[cc], [city]], text);
  }
});

test('a text cut by a list is a part, its board\'s condition is kept, and coverage names what to read next', () => inWorkspace(async ws => {
  const { importJobs, readCoverage } = require('../../lib/discovery/search');
  const row = { title: 'Operations Manager', company: 'Blue Rides', location: 'Riyadh, Saudi Arabia', url: 'https://example.com/1' };
  await importJobs(ws, [{ ...row, source: 'bayt', description: 'Saudi nationals only, 10 years.', descriptionStatus: 'partial' }], plan());
  await importJobs(ws, [{ ...row, source: 'freehire', description: 'We run a growing service company with friendly teams. '.repeat(30).slice(0, 1000), descriptionStatus: 'full' }], plan());
  const [job] = Object.values(JSON.parse(fs.readFileSync(path.join(ws, '.crew', 'snapshot.json'), 'utf8')).jobs);
  assert.equal(job.descriptionStatus, 'partial');
  assert.match(job.description, /Saudi nationals only/);
  await importJobs(ws, [{ title: 'Operations Manager', company: 'Green Rides', location: 'Riyadh, Saudi Arabia', url: 'https://example.com/2', source: 'bayt' }], plan());
  assert.ok(readCoverage(ws, plan()).readNext.some(j => j.company === 'Green Rides'));
}));

test('a search repeated the next day keeps what was found before, and other spellings are one job', () => inWorkspace(async ws => {
  const { importJobs, runSearch, readCoverage, findSaved } = require('../../lib/discovery/search');
  const text = `Requirements\n- Lead daily operations\n${'We run a growing service company with friendly teams in many places. '.repeat(8)}`;
  await importJobs(ws, [{ title: 'Operations Manager', company: 'AtkinsRéalis', location: 'Riyadh, Saudi Arabia', url: 'https://example.com/9', source: 'web', description: text, descriptionStatus: 'full' }], plan());
  const file = path.join(ws, '.crew', 'search', 'state.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), key: plan().key, rounds: 2, finished: true }));
  const readers = { SEARCHES: {}, BOARDS: {}, readEmployer: async () => ({ jobs: [] }), readCareerSite: async () => ({ jobs: [] }), fillDescription: async j => j, setFinishBy: () => {} };
  const again = await runSearch(ws, { ...plan(), api: [], internal: { ...plan().internal, employers: [], careerSites: [], queries: [] } }, { readers, seconds: 2 });
  assert.equal(again.newInThisSearch, 0);
  const report = readCoverage(ws, plan());
  assert.ok([...report.strong, ...report.look].some(j => j.company === 'AtkinsRéalis'));
  for (const [title, company, hit] of [['Operations Manager', 'Atkins Realis Group', true], ['Operations Manager', 'Other Firm', false]]) assert.equal(Boolean(findSaved(ws, { title, company, url: 'https://other.example/1' })), hit, company);
}));

test('boards: no results is no result, a city list instead of an answer is none, and CX is customer experience', () => {
  const { readBoardPage, boardsToRead } = require('../../lib/discovery/board-pages');
  const { matchTitle, widenTitles, boardTitles } = require('../../lib/discovery/titles');
  assert.equal(readBoardPage({ url: 'https://sabbar.com/en/jobs/r-x', text: 'Jobs\nNo results\nTry another word' }).kind, 'empty');
  const cards = Array.from({ length: 12 }, (_, i) => `<tr><td><a href="/saudi-arabia/jobs/site-engineer-66000${i + 10}">Site Engineer ${i}</a></td><td>Blue Build ${i}</td><td>Riyadh</td><td>7 Dec</td></tr>`).join('');
  const page = readBoardPage({ url: 'https://www.gulftalent.com/jobs/search?search_keyword=Customer%20Care%20Manager', html: `<title>Jobs</title><p>1,170 Jobs found</p><table>${cards}</table>` });
  assert.deepEqual([page.kind, page.rows.length, page.searched], ['empty', 0, true]);
  const tanqeeb = readBoardPage({ url: 'https://saudi.tanqeeb.com/jobs-in-saudi/all/jobs/021454148.html', title: 'Head of Operations | Jobs in Riyadh | TanQeeb Jobs', text: `Head of Operations\nOn-site\nFull Time\n-\nSaudi , Riyadh\n1 month ago\nJob Details\n${'Lead operations and collections across the city. '.repeat(12)}` });
  assert.notEqual(tanqeeb.rows[0].company, 'On-site');
  const wide = widenTitles(['Director of Customer Experience', 'Head of Customer Service'], ['en']);
  assert.equal(matchTitle('Director - CX & Satisfaction (SA1)', wide).fit, 'yes');
  assert.notEqual(matchTitle('Client Services Director', wide).fit, 'no');
  const titles = ['Director of Customer Experience', 'Director of Operations', 'Head of Collections', 'Head of Customer Service', 'Country Manager'];
  assert.ok(boardTitles(titles, 7).includes('Head of Operations') || boardTitles(titles, 7).includes('Head of Customer Experience'));
  const round = boardsToRead(buildPlan({ titles, countries: ['Saudi Arabia'], cities: ['Riyadh'] }));
  assert.ok(!round.some(b => b.id === 'sabbar'), 'a board whose terms forbid it waits for the user');
  assert.ok(round.find(b => b.id === 'bayt').left.length >= 7);
});

test('the same leading post fits however it is written', () => {
  const { widenTitles, matchTitle } = require('../../lib/discovery/titles');
  for (const s of ['Customer Service', 'Operations', 'Human Resources', 'Supply Chain', 'Internal Audit', 'Digital Marketing', 'Compliance', 'Real Estate']) {
    const forms = [`Head of ${s}`, `Director of ${s}`, `${s} Director`, `VP ${s}`, `${s} Manager`, `Senior ${s} Manager`];
    for (const want of forms.slice(0, 3)) {
      const wide = widenTitles([want], ['en', 'ar']);
      for (const f of forms) assert.notEqual(matchTitle(f, wide).fit, 'no', `${want} <- ${f}`);
    }
  }
});

test('Mansbk: cards become rows without the site\'s own pay estimate, and each kind of work is asked for once', async () => {
  const make = require('../../lib/discovery/sites-boards');
  const card = '<a class="card jcard jjob feat" href="/jobs/view/ab12cd34-operations-manager?lang=en"><h3 dir="auto">Operations Manager</h3><div class="jjob-meta"><bdi>Blue Rides</bdi><span>·</span><bdi>Riyadh</bdi></div><span class="jbadge jbadge-est">SAR ~15,500–24,500</span><time class="jjob-ago" datetime="2027-01-01">yesterday</time></a>';
  let asked = '';
  const tools = { page: async url => { asked = url; return `<div>${card}</div>`; }, job: (source, j) => ({ source, ...j }), text: s => s, decode: s => s, join: (...p) => p.filter(Boolean).join(', '), countryName: c => c, xmlLinks: () => [], readAdvertPage: async () => ({}) };
  const { mansbk } = make(tools).SEARCHES;
  const queries = mansbk.queries({ countries: ['SA'], cities: [{ name: 'Riyadh', country: 'SA' }], terms: ['Director of Operations', 'Head of Operations', 'Head of Customer Service', 'مدير عمليات'] });
  assert.deepEqual(queries.slice(0, 2).map(q => q.words), ['Operations Manager', 'Customer Service Manager']);
  assert.ok(queries.length <= 12 && queries.some(q => q.words === 'مدير عمليات'));
  const { jobs } = await mansbk.read(queries[0]);
  assert.match(asked, /q=Operations%20Manager&city=riyadh/);
  assert.deepEqual([jobs[0].title, jobs[0].company, jobs[0].location, jobs[0].postedAt, jobs[0].compensation], ['Operations Manager', 'Blue Rides', 'Riyadh, Saudi Arabia', '2027-01-01', undefined]);
  assert.deepEqual(mansbk.queries({ countries: ['EG'], cities: [], terms: ['x'] }), []);
});

test('Arabic words with "for" and "and" written onto them, and other names of customer experience, are read', () => {
  const { widenTitles, matchTitle, wantedWords } = require('../../lib/discovery/titles');
  const wide = widenTitles(['Director of Customer Experience', 'Director of Operations'], ['en', 'ar']);
  for (const t of ['Operational Excellence Manager', 'Associate Director - Operational Readiness', 'Director of End-User Experience & Care', 'Experience Senior Manager', 'مدير تجربة المستفيدين', 'المدير الأول لتجربة العملاء وتحليلات السوق', 'المدير الأول لعمليات النقل']) assert.notEqual(matchTitle(t, wide).fit, 'no', t);
  assert.equal(matchTitle('Client Success Manager', widenTitles(['Customer Success Manager'], ['en'])).fit, 'yes');
  for (const t of ['User Experience Designer', 'Employee Experience Manager', 'Operational Risk Manager', 'Operational Technology Manager']) assert.equal(matchTitle(t, wide).fit, 'no', t);
  assert.match('director cx & satisfaction', new RegExp(wantedWords({ titles: ['Director of Customer Experience'], local: { ar: [] } }), 'i'));
});

test('one post on two sites is one job when the employer carries a second or a longer name', () => {
  const { JobSet, sameEmployerName } = require('../../lib/discovery/search');
  const set = new JobSet();
  const post = { title: 'Director, Event Operations', company: 'Example City Investment Company', location: 'Riyadh, Saudi Arabia', url: 'https://jobs.example.com/1', source: 'workable', description: 'For Saudi nationals.' };
  set.add(post);
  const again = set.add({ ...post, company: 'Example City | مدينة المثال', url: 'https://www.linkedin.com/jobs/view/4100000031', source: 'linkedin', description: '' });
  assert.equal(again.isNew, false);
  assert.deepEqual([again.entry.company, again.entry.description, again.entry.alsoOn], [post.company, 'For Saudi nationals.', ['https://www.linkedin.com/jobs/view/4100000031']]);
  // Another city, no city, another title, a hidden employer or a second advert on the same site stay separate.
  const other = { ...post, company: 'Example City', source: 'linkedin' };
  for (const [n, change] of [{ location: 'Jeddah, Saudi Arabia' }, { location: 'Saudi Arabia' }, { title: 'Director, Event Planning' }, { company: 'Confidential' }, { source: 'workable' }].entries()) assert.equal(set.find({ ...other, url: `https://x.example/${n}`, ...change }), null, JSON.stringify(change));
  assert.equal(sameEmployerName('نايلة | Nayla', 'Nayla Finance'), true);
  assert.equal(sameEmployerName('Nayla | نايلة', 'Noon | نون'), false);
});
