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

const { collectFacts, contentStems, stripTags } = require('./fact-check');

const WEAK_START_RE = /^(?:(?:was |were )?(?:responsible for|tasked with|in charge of|involved in|worked (?:on|with|as|in)|duties|helped (?:with|in)|assisted (?:with|in)|participated in|handled various|supported various)(?![\p{L}])|قمت ب|تم |مسؤول عن|مسؤولة عن|المشاركة في|العمل على)/iu;
const WEAK_WORDS_RE = /\b(?:results?-driven|passionate|dynamic|proven track record|team player|hard-?working|detail-oriented|self-motivated|go-getter|excellent communication|fast-paced|leverag(?:e|ed|ing)|spearhead(?:ed|ing)|synerg\w+)\b|شخصية طموحة|روح الفريق|تحت ضغط|بيئة عمل محفزة/iu;
// Words of every posting; they say nothing about this one.
const POSTING_NOISE = new Set(contentStems(`experience years work working job role position company team teams ability skills strong excellent required requirements preferred
  responsibilities qualifications degree bachelor candidate knowledge including ensure support develop manage management manager lead leading senior director head business new based
  environment opportunity apply successful ideal related relevant field across within using high level good best plus must minimum least proven understanding
  saudi arabia riyadh professional communication english arabic looking seeking join partner partnering client organization organisation key main
  product products solution solutions result results refer someone vision confidential improve improving improvement improvements talent offer please apply website
  provide maintain establish execute perform implement define drive oversee coordinate identify review monitor prepare report reporting daily overall`));
const textOf = v => stripTags(typeof v === 'object' && v !== null ? String(v.text || '') : String(v || '')).trim();
const hasFigure = text => /[\d\u0660-\u0669]|\b(?:six|seven)-figure\b|\bmulti-million\b|\b(?:doubled|tripled|halved)\b/i.test(text);

/** The posting's own subjects: what it repeats, or puts in its title. Stem -> the word as written. */
function postingSubjects(job) {
  const title = new Set(contentStems(job.title || ''));
  const employer = new Set(contentStems(job.company || ''));
  const counts = new Map();
  for (const word of `${job.title || ''} ${stripTags(job.description || '')}`.replace(/<[^>]+>/g, ' ').match(/[\p{L}][\p{L}-]{3,}/gu) || []) {
    const [stem] = contentStems(word);
    if (!stem || POSTING_NOISE.has(stem) || employer.has(stem)) continue;
    const seen = counts.get(stem) || { word: word.toLowerCase(), n: 0 };
    seen.n++;
    counts.set(stem, seen);
  }
  return [...counts].filter(([stem, c]) => c.n >= 2 || title.has(stem)).sort((a, b) => b[1].n - a[1].n).slice(0, 15).map(([stem, c]) => ({ stem, word: c.word }));
}

/**
 * @param {Object} doc a normalized CV
 * @param {{job?: Object, dossier?: Object, facts?: string[]}} [context]
 * @returns {Array<{where: string, words: string, tip: string}>} the most useful first, six at most
 */
function findWeakSpots(doc, { job = {}, dossier = {}, facts = [] } = {}) {
  const out = [];
  const add = (where, words, tip) => out.push({ where, words, tip });
  const summary = textOf(doc.summary);
  const jobs = (doc.experience || []).map(e => ({ name: e.employer || e.company || '', title: e.title || '', intro: e.intro || '', bullets: (e.bullets || []).map(textOf) }));
  const extra = (doc.sections || []).flatMap(x => (x.items || []).map(textOf));
  const early = (doc.sections || []).filter(x => x.before === 'experience').flatMap(x => (x.items || []).map(textOf));
  const bullets = jobs.flatMap(j => j.bullets);

  // 1. What the posting asks for and the user has, but the reader does not see (early enough).
  const top = new Set(contentStems([doc.candidate && doc.candidate.headline, summary, ...early, ...(jobs[0] ? [jobs[0].title, jobs[0].intro, ...jobs[0].bullets] : [])].join('. ')));
  const whole = new Set([...top, ...contentStems([...extra, ...bullets, ...jobs.flatMap(j => [j.title, j.intro]), ...(doc.skillGroups || []).flatMap(g => (g.items || []).map(textOf))].join('. '))]);
  const known = new Set(contentStems(collectFacts(dossier, facts).facts.map(f => f.text).join('. ')));
  const subjects = postingSubjects(job);
  const words = list => list.slice(0, 6).map(s => s.word).join(', ');
  const unused = subjects.filter(s => !whole.has(s.stem) && known.has(s.stem));
  if (unused.length) add('cv', words(unused), 'The posting stresses these and the user has told you about them, but the CV does not mention them. Add the proof.');
  const low = subjects.filter(s => whole.has(s.stem) && !top.has(s.stem));
  if (low.length) add('first page', words(low), 'The posting stresses these, and the CV only shows them further down. Bring the strongest one into the summary or a short results section before the experience.');

  // 2. The summary carries the best result.
  if (summary && !hasFigure(summary) && bullets.some(hasFigure)) add('summary', summary.split(/\s+/).slice(0, 8).join(' '), 'No result in the summary yet. Put the best one for this job there, with its figure.');

  // 3. Lines that describe a duty.
  const weak = bullets.find(b => WEAK_START_RE.test(b));
  if (weak) add('bullet', weak.split(/\s+/).slice(0, 8).join(' '), 'This opens like a job description. Start with what the user did, then its size and what changed.');
  for (const j of jobs.slice(0, 2)) {
    if (j.bullets.length > 1 && !hasFigure(j.bullets[0]) && j.bullets.slice(1).some(hasFigure)) add(j.name, j.bullets[0].split(/\s+/).slice(0, 8).join(' '), 'A line with a result stands lower in this job. Consider opening with it.');
  }
  const thin = bullets.filter(b => !hasFigure(b) && b.split(/\s+/).length < 11);
  if (bullets.length >= 4 && thin.length >= bullets.length / 2) add('bullets', thin[0], 'Many lines only name a task. Ask the user two easy questions, with ranges to pick from (how many, how often, what it was before), and add size or result to the lines that matter for this job.');
  const openings = new Map();
  for (const b of bullets) { const w = (b.match(/^[\p{L}-]+/u) || [''])[0].toLowerCase(); if (w) openings.set(w, (openings.get(w) || 0) + 1); }
  const [verb, times] = [...openings].sort((a, b) => b[1] - a[1])[0] || ['', 0];
  if (times >= 4) add('bullets', verb, `${times} lines open with this word. Vary them.`);
  const long = bullets.find(b => b.split(/\s+/).length > 45);
  if (long) add('bullet', long.split(/\s+/).slice(0, 8).join(' '), 'Too long to read in one look. Split it, or keep the half that matters for this job.');
  const empty = [summary, ...extra, ...bullets].map(t => t.match(WEAK_WORDS_RE)).find(Boolean);
  if (empty) add('wording', empty[0], 'Every CV says this. Say the thing that would make the reader think it.');
  return out.slice(0, 6);
}

module.exports = { findWeakSpots, postingSubjects };
