'use strict';

/**
 * JobHunt Crew — The page with every job
 *
 * "All jobs.html" in the user's own folder: best first, with the reason, the doubt and the advert's own words.
 * One file, no network, works by double click. Arabic stands beside the English only for a user who speaks it.
 *
 * @module lib/discovery/job-page
 */

const path = require('path');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const FILE = 'All jobs.html';
const SECTIONS = {
  strong: ['Strong', 'الأقوى ليك', 'Your kind of work, your level, your place.', 'نفس شغلك ومستواك ومكانك.'],
  look: ['Worth a look', 'تستاهل نظرة', 'Close, with one thing to check.', 'قريبة، وفيها حاجة واحدة محتاجة تتأكد منها.'],
  blocked: ['A condition may stop you', 'فيها شرط ممكن يمنعك', 'The advert\'s own words stand under each job.', 'نص الشرط مكتوب تحت كل وظيفة.'],
  unlikely: ['Probably not for you', 'غالبًا مش ليك', 'Kept so that nothing is hidden.', 'موجودة عشان مفيش حاجة تستخبى.']
};
const esc = s => String(s || '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** English, with the Arabic beside it when the user reads it. */
const both = arabic => (en, ar) => (arabic ? `${en} · <bdi lang="ar">${ar}</bdi>` : en);

function row(job, t) {
  const link = /^https?:/i.test(job.url || '');
  const title = link ? `<a href="${esc(job.url)}" target="_blank" rel="noopener noreferrer">${esc(job.title)}</a>` : esc(job.title);
  const facts = [job.company, /^unknown$/i.test(job.location || '') ? '' : job.location, /^\d{4}-\d\d-\d\d/.test(job.postedAt || '') ? job.postedAt.slice(0, 10) : ''].filter(Boolean).map(f => `<bdi>${esc(f)}</bdi>`).join(' · ');
  const notes = [
    job.applied && `<p class="sent">${t('Applied', 'قدّمت عليها')} <bdi>${esc(job.applied)}</bdi></p>`,
    job.appliedThere && `<p class="note">${t('You applied there before', 'قدّمت هناك قبل كده')}: <bdi>${esc(job.appliedThere)}</bdi></p>`,
    job.workedThere && `<p class="note">${t('You worked there', 'اشتغلت هناك قبل كده')}</p>`,
    job.sameAs && `<p class="note">${t('Same advert as', 'نفس إعلان')}: <bdi>${esc(job.sameAs)}</bdi></p>`,
    job.quote ? `<blockquote dir="auto">${esc(job.quote)}</blockquote>` : job.doubt && `<p class="note" dir="auto">${esc(job.doubt)}</p>`
  ].filter(Boolean).join('');
  return `<li><h3 dir="auto">${title}</h3><p class="facts">${facts}</p>${notes}</li>`;
}

/**
 * @param {{strong: object[], look: object[], blocked: object[], unlikely: object[]}} groups - from bestFirst()
 * @param {{arabic?: boolean}} [options]
 */
function writeJobPage(workspace, groups, { arabic = false } = {}) {
  const t = both(arabic);
  const sections = Object.entries(SECTIONS).map(([id, [en, ar, hint, hintAr]]) => {
    const jobs = groups[id] || [];
    return `<details id="${id}"${id === 'strong' || id === 'look' ? ' open' : ''}>
<summary>${t(en, ar)} <bdi class="n">${jobs.length}</bdi></summary>
<p class="hint">${hint}</p>${arabic ? `\n<p class="hint" lang="ar" dir="rtl">${hintAr}</p>` : ''}
<ol>${jobs.map(j => row(j, t)).join('\n')}</ol>
</details>`;
  }).join('\n');
  writeFileAtomicWithRetry(path.join(workspace, FILE), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>All jobs</title>
<style>
:root{color-scheme:light dark;--ink:#1c2430;--soft:#5b6675;--line:#dde2e8;--page:#fbfbfa;--link:#0b57a4;--warn:#8a3b12;--ok:#1c6b43}
@media (prefers-color-scheme:dark){:root{--ink:#e8ebef;--soft:#a3adba;--line:#343c47;--page:#14181d;--link:#8abdf5;--warn:#f0a982;--ok:#7fd3a5}}
body{font:16px/1.55 "Segoe UI",system-ui,-apple-system,Tahoma,sans-serif;color:var(--ink);background:var(--page);max-width:52rem;margin:0 auto;padding:2rem 1rem 4rem}
h1{font-size:1.5rem;margin:0 0 1rem}
input{font:inherit;color:inherit;width:100%;box-sizing:border-box;padding:.6rem .75rem;border:1px solid var(--line);border-radius:.4rem;background:transparent}
input:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid var(--link);outline-offset:2px}
details{margin-top:1.75rem}
summary{cursor:pointer;font-size:1.15rem;font-weight:600;padding:.3rem 0}
.n{color:var(--soft);font-weight:500;margin-inline-start:.35rem}
bdi{white-space:normal}.facts bdi{display:inline-block}
.hint,.facts,.note{color:var(--soft);margin:.1rem 0}
ol{list-style:none;margin:.75rem 0 0;padding:0}
li{padding:.8rem 0;border-top:1px solid var(--line)}
h3{font-size:1rem;margin:0;font-weight:600}
a{color:var(--link)}
.note,blockquote{font-size:.925rem}
blockquote{margin:.35rem 0 0;color:var(--warn)}
.sent{color:var(--ok);font-weight:600;margin:.2rem 0 0}
</style></head><body>
<h1>${t('All jobs', 'كل الوظايف')}</h1>
<label><span class="hint">${t('Filter by title, employer or city', 'دوّر بالمسمى أو الشركة أو المدينة')}</span><input type="search" id="q" autocomplete="off" dir="auto"></label>
${sections}
<script>
const q=document.getElementById('q'),items=[...document.querySelectorAll('li')].map(el=>[el,el.textContent.toLowerCase()]);
q.addEventListener('input',()=>{const words=q.value.toLowerCase().split(/\\s+/).filter(Boolean);
for(const [el,text] of items)el.hidden=!words.every(w=>text.includes(w));
for(const d of document.querySelectorAll('details')){const n=d.querySelectorAll('li:not([hidden])').length;d.querySelector('.n').textContent=n;if(words.length&&n)d.open=true}});
</script>
</body></html>
`, 'utf8');
  return FILE;
}

module.exports = { writeJobPage };
