'use strict';

/**
 * JobHunt Crew — What would make this CV stronger
 *
 * Reads a finished CV next to the posting and names the few changes that lift it most:
 * proof that is missing or stands too low, lines that say what the job was and not what came
 * of it. Suggestions for the writer. They never hold back a file and never touch the text.
 *
 * @module lib/honest-cv/cv-strength
 */

const { collectFacts, contentStems, stripTags, readNumbers } = require('./fact-check');
const { chooseFormat } = require('./cv-format');
const { advertTerms, textLines, findIn, scriptOf, canCompare } = require('./answer-table');
const { isPaper, languagesIn, readTerms } = require('./same-terms');

const WEAK_START_RE = /^(?:(?:was |were )?(?:responsible for|tasked with|in charge of|involved in|worked (?:on|with|as|in)|duties|helped (?:with|in)|assisted (?:with|in)|participated in|handled various|supported various)(?![\p{L}])|قمت ب|تم |مسؤول عن|مسؤولة عن|المشاركة في|العمل على)/iu;
const WEAK_WORDS_RE = /\b(?:results?-driven|passionate|dynamic|proven track record|team player|hard-?working|detail-oriented|self-motivated|go-getter|excellent communication|fast-paced|leverag(?:e|ed|ing)|spearhead(?:ed|ing)|synerg\w+)\b|شخصية طموحة|روح الفريق|تحت ضغط|بيئة عمل محفزة/iu;
const textOf = v => stripTags(typeof v === 'object' && v !== null ? String(v.text || '') : String(v || '')).trim();
const hasFigure = text => /[\d\u0660-\u0669]|\b(?:six|seven)-figure\b|\bmulti-million\b|\b(?:doubled|tripled|halved)\b/i.test(text) || readNumbers(text).length > 0; // "from six hours to two minutes" counts too

// How big a job was: people, places or money.
const SCALE_RE = /\d[\d,.]*\+?\s*(?:k|m|bn|million|billion|%|people|staff|employees|engineers|nurses|agents|drivers|reports|sites|branches|stores|shops|countries|beds|rooms|m²|vehicles|personnes|magasins|mitarbeiter\p{L}*|standorte\p{L}*|personas|tiendas|موظف\p{L}*|فرع\p{L}*|فروع|مليون|سرير\p{L}*|دول)(?!\p{L})|(?:team|équipe|equipo|فريق)\s+(?:of|von|de|من)\s+\d|[$€£]\s?\d|(?<!\p{L})(?:led|leads?|managed?|manages|ran|runs?|supervised?|dirige|leitet|قيادة|إدارة)\s+(?:about |over |up to |نحو )?\d|\b(?:six|seven|eight|nine)-figure\b/iu;
// What a few easy questions are about, at each level.
const QUESTIONS = {
  'first-job': 'about study, projects, clubs or side jobs (how many people it was for, how long it took, what came of it, which grade or comment it got)',
  specialist: 'with ranges to pick from (how many a day or a week, how often, what it was before, who uses the result)',
  manager: 'with ranges to pick from (how many people and sites, which budget or volume, what it was before they took over)',
  executive: 'with ranges to pick from (revenue or budget, people and countries, what changed in how many years, what the board decided on their proposal)'
};

// Words of rank. A headline may use one that no title held so far has, but the reader will compare.
const RANK_RE = /(?<!\p{L})(?:leader|head|manager|director|chief|executive|president|vp|قائد(?:ة)?|قيادة|قيادي(?:ة)?|مدير(?:ة)?|رئيس(?:ة)?)(?!\p{L})/iu;
const MOVING_RE = /moving into|deputy|assistant|applying|towards|نائب|مساعد|الانتقال/iu;
// Work of a first post, which pulls a leader's CV down.
const SMALL_TASK_RE = /^(?:count(?:s|ed)?|enter(?:s|ed)?|typ(?:es|ed)|sort(?:s|ed)?|print(?:s|ed)?|scan(?:s|ned)?|fil(?:es|ed) (?:papers|documents|paperwork)|answer(?:s|ed)? (?:the )?(?:phone|calls)|جرد|إدخال|أرشفة)(?!\p{L})/iu;
const DATE_RE = /(?<!\p{L})(?:in|since|by|عام|في|سنة|منذ)\s+(?:\p{L}+\s+)?(?:19|20)\d\d(?!\d)/iu;
/** A part of a line that tells when a thing was done and neither how big it was nor what it changed. */
function datedOnly(text) {
  return text.split(/[;؛]|\.\s/).map(s => s.trim()).find(s => DATE_RE.test(s) && s.split(/\s+/).length <= 18 &&
    !readNumbers(s).some(n => !n.isYear && (n.value > 3 || n.pct || n.unit)) && !/(?<!\p{L})(?:cut|reduc\w+|rais\w+|sav\w+|led|built|wrote|trained|mapped|tested|design\w+|so that|from .+ to)(?!\p{L})|خفض|قيادة|تدريب|بناء/iu.test(s)) || '';
}

/** The posting's own subjects: what it asks for by name, and what it repeats or puts in its title. */
function postingSubjects(job) {
  const title = new Set(contentStems(job.title || ''));
  const counts = new Map();
  for (const word of stripTags(job.description || '').match(/[\p{L}][\p{L}-]{2,}/gu) || []) for (const s of contentStems(word)) counts.set(s, (counts.get(s) || 0) + 1);
  const asked = advertTerms(job.description, job).filter(t => t.ask !== 'plus');
  const strong = asked.filter(t => t.isStrong).map(t => ({ word: t.term, isStrong: true }));
  const taken = new Set(strong.flatMap(t => contentStems(t.word)));
  // Of its plain nouns only those that come back, one word each.
  const plain = asked.filter(t => !t.isStrong).flatMap(t => t.term.split(' ')).filter(w => {
    const [s] = contentStems(w);
    if (!s || taken.has(s) || !(title.has(s) || counts.get(s) >= 2)) return false;
    taken.add(s);
    return true;
  }).map(word => ({ word, isStrong: false }));
  return [...strong, ...plain].slice(0, 20);
}

/**
 * @param {Object} doc a normalized CV
 * @param {{job?: Object, dossier?: Object, facts?: string[], format?: Object, pages?: number, lastPageFill?: number}} [context] `format` comes from chooseFormat(); the last two from the finished file
 * @returns {Array<{where: string, words: string, tip: string}>} the most useful first, six at most
 */
function findWeakSpots(doc, { job = {}, dossier = {}, facts = [], format = chooseFormat(doc, job, { level: doc.level }), pages = null, lastPageFill = null } = {}) {
  const out = [];
  const add = (where, words, tip) => out.push({ where, words, tip });
  const summary = textOf(doc.summary);
  const jobs = (doc.experience || []).map(e => ({ name: e.employer || e.company || '', title: e.title || '', intro: e.intro || '', bullets: (e.bullets || []).map(textOf) }));
  const extra = (doc.sections || []).flatMap(x => (x.items || []).map(textOf));
  const early = (doc.sections || []).filter(x => x.before === 'experience').flatMap(x => (x.items || []).map(textOf));
  const bullets = jobs.flatMap(j => j.bullets);

  const { level, field, years } = format;
  const leads = level === 'manager' || level === 'executive';

  // 0. The length, seen in the finished file.
  const max = format.pages.max;
  if (pages && max && pages > max) add('length', `${pages} pages`, `${max} ${max === 1 ? 'page does' : 'pages do'} more for this career. Leave out what this job does not need, oldest first.`);
  else if (pages > 1 && lastPageFill !== null && lastPageFill < 0.35) add('length', `last page ${Math.round(lastPageFill * 100)}% full`, `The last page holds only a few lines. Cut about ${Math.max(3, Math.round(lastPageFill * 50))} lines to save it, or add proof you left out.`);

  // 1. What the posting asks for and the user has, but the reader does not see (early enough).
  const under = textLines(jobs.flatMap(j => [j.title, j.intro, ...j.bullets]).join('\n'));
  const above = textLines([summary, ...early].join('\n'));
  const top = textLines([doc.candidate && doc.candidate.headline, summary, ...early, ...(jobs[0] ? [jobs[0].title, jobs[0].intro, ...jobs[0].bullets] : [])].join('\n'));
  const further = textLines([...extra, ...bullets, ...jobs.flatMap(j => [j.title, j.intro])].join('\n'));
  const listed = textLines((doc.skillGroups || []).flatMap(g => (g.items || []).map(textOf)).join('\n'));
  const known = textLines(collectFacts(dossier, facts).facts.map(f => f.text).join('\n'));
  const script = scriptOf([...top, ...further]);
  // Languages, degrees and licences have their own places.
  const subjects = postingSubjects(job).filter(s => canCompare(s.word, s.isStrong, script) && !isPaper(s.word));
  const isIn = (lines, s) => Boolean(findIn(lines, s.word, s.isStrong));
  const words = list => list.slice(0, 6).map(s => s.word).join(', ');
  const floating = jobs.length ? subjects.filter(s => isIn(above, s) && !isIn(under, s)) : [];
  if (floating.length) add('experience', words(floating), 'These stand only in the summary or the results. Say them also under the job where they happened, first among its lines: that is where a reader looks for proof.');
  const headline = String((doc.candidate || {}).headline || '');
  const held = jobs.map(j => j.title).join(' ; ');
  const rank = headline.replace(/\b(?:deputy|assistant) (?:to|of)\b.*$|نائب.*$/iu, '').match(RANK_RE);
  if (rank && held && !RANK_RE.test(held) && !MOVING_RE.test(headline) && !readTerms(headline).shows(jobs[0].title)) add('headline', rank[0], `A step above every title held, and the reader meets "${jobs[0].title}" right below it. Start from that title and put the strongest proof beside it. Keep the word if the user wants it.`);
  const unused = subjects.filter(s => ![top, further, listed].some(l => isIn(l, s)) && isIn(known, s));
  if (unused.length) add('cv', words(unused), 'The posting stresses these and the user has told you about them, but the CV does not mention them. Add the proof.');
  const low = subjects.filter(s => !isIn(top, s) && isIn(further, s));
  if (low.length && pages !== 1) add('first page', words(low), 'The posting stresses these, and the CV only shows them further down. Bring the strongest one into the summary or a short results section before the experience, and keep it under its job.');

  // 2. The summary carries the best result.
  if (summary && !hasFigure(summary) && bullets.some(hasFigure)) add('summary', summary.split(/\s+/).slice(0, 8).join(' '), 'No result in the summary yet. Put the best one for this job there, with its figure.');

  // 3. Lines that describe a duty.
  const weak = bullets.find(b => WEAK_START_RE.test(b));
  if (weak) add('bullet', weak.split(/\s+/).slice(0, 8).join(' '), 'This opens like a job description. Start with what the user did, then its size and what changed.');
  for (const j of jobs.slice(0, 2)) {
    if (j.bullets.length > 1 && !hasFigure(j.bullets[0]) && j.bullets.slice(1).some(hasFigure)) add(j.name, j.bullets[0].split(/\s+/).slice(0, 8).join(' '), 'A line with a result stands lower in this job. Consider opening with it.');
  }
  const when = [...bullets, ...early].map(datedOnly).find(Boolean);
  if (when) add('bullet', when.split(/\s+/).slice(0, 9).join(' '), 'This says when, not what. Ask for their part in it, its size or what it changed.');
  const small = leads && jobs[0] && jobs[0].bullets.find(b => SMALL_TASK_RE.test(b));
  if (small) add(jobs[0].name, small.split(/\s+/).slice(0, 8).join(' '), 'This reads below the level of the post applied for. Move it to the end of the job, or leave it out.');
  const tails = early.map(t => (t.match(/\(([^()]{3,60})\)[.]?$/) || [])[1]).filter(Boolean);
  if (tails.length >= 3 && new Set(tails).size === 1) add('results', `(${tails[0]})`, `The same employer stands in brackets ${tails.length} times. Name it once, or only where a result comes from another job.`);
  const named = languagesIn((doc.skillGroups || []).map(g => (g.items || []).map(textOf).join('; ')).concat(extra).join('\n'));
  // "English (good; all emails in English)" names it twice and its level once.
  const unnamed = named.filter(l => !named.some(o => o.name === l.name && o.level));
  const levels = new Map((((dossier || {}).preferences || {}).languages || []).filter(l => l && l.level).map(l => [(languagesIn(String(l.name))[0] || {}).name, String(l.level)]));
  const bare = unnamed.find(l => levels.has(l.name));
  if (bare) add('languages', bare.name, `The reader looks for the level. Write it beside the language; the user said "${levels.get(bare.name).slice(0, 60)}".`);
  // One strong figure told three times reads like the only one.
  const figures = new Map();
  for (const t of [summary, ...early, ...bullets]) for (const f of new Set(String(t || '').match(/\d[\d,.]*\s?%|\bfrom \S+ (?:\S+ ){0,3}to \S+/gi) || [])) figures.set(f.toLowerCase(), (figures.get(f.toLowerCase()) || 0) + 1);
  const often = [...figures].find(([, n]) => n > 2);
  if (often) add('figures', often[0], `This result is told ${often[1]} times. Once at the top and once under its job is enough; use the room for another.`);
  const thin = bullets.filter(b => !hasFigure(b) && b.split(/\s+/).length < 11);
  if (bullets.length >= 4 && thin.length >= bullets.length / 2) add('bullets', thin[0], `Many lines only name a task. Ask the user two easy questions ${QUESTIONS[level]}, and add size or result to the lines that matter for this job.`);

  // 4. What a reader expects at this level and in this field.
  if (leads && jobs.length && !SCALE_RE.test([summary, ...early, jobs[0].intro, ...jobs[0].bullets].join(' '))) add(jobs[0].name, jobs[0].title, `Nothing says how big this job is. Ask ${QUESTIONS[level].replace(/, what .*/, ')')}, and put it in the line about the job.`);
  if (leads && years >= 8 && !early.length && bullets.filter(hasFigure).length >= 3) add('first page', jobs[0] ? jobs[0].title : '', 'A leader is read for results first. Put three to five of the best ones, from any job, in a short section before the experience.');
  if (level === 'first-job' && !extra.length && bullets.length < 6) add('cv', 'projects', 'There is room for more than jobs. Ask about a study project, a club, volunteering, a side job or something they made, and give the best two a section.');
  if ((field === 'health' || field === 'trade' || field === 'doctor') && !(doc.certifications || []).length) add('certifications', 'licence', 'The employer looks for the licence and certificates first, and there are none. Ask which ones the user holds and until when they are valid.');
  if (field === 'creative' && !((doc.candidate || {}).contact || {}).website) add('contact', 'portfolio', 'People hire for this work by what they can see. Ask for a link to the portfolio.');
  const old = (format.jobs || []).slice(1).filter(plan => jobs.some(x => x.name === plan.employer && x.title === plan.title && x.bullets.length >= plan.bullets + 2 && plan.bullets <= 1));
  if (old.length) add('early jobs', old.map(o => o.title).slice(0, 4).join(', '), 'These say little for this job now and take room from what does. One short line each, or no bullets at all: then they stand in one line with their dates.');
  if (format.gap && level !== 'first-job' && !(doc.gaps || []).length) add('dates', `${format.gap.months} months`, 'There is a break the CV does not mention. Ask once what it was; a calm line in its place stops the reader from guessing. If the user would rather not, leave it.');

  const openings = new Map();
  for (const b of bullets) { const w = (b.match(/^(?:\p{L}{1,2}\s+)?[\p{L}-]+/u) || [''])[0].toLowerCase(); if (w) openings.set(w, (openings.get(w) || 0) + 1); }
  const [verb, times] = [...openings].sort((a, b) => b[1] - a[1])[0] || ['', 0];
  if (times >= 4) add('bullets', verb, `${times} lines open with this word. Vary them.`);
  const long = bullets.find(b => b.split(/\s+/).length > 45);
  if (long) add('bullet', long.split(/\s+/).slice(0, 8).join(' '), 'Too long to read in one look. Split it, or keep the half that matters for this job.');
  const empty = [summary, ...extra, ...bullets].map(t => t.match(WEAK_WORDS_RE)).find(Boolean);
  if (empty) add('wording', empty[0], 'Every CV says this. Say the thing that would make the reader think it.');
  return out.slice(0, 6);
}

module.exports = { findWeakSpots, postingSubjects };
