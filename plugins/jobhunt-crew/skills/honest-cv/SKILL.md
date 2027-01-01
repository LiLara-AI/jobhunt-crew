---
name: honest-cv
description: "Writes a finished CV (resume) and cover letter for one job, in the language of the posting (17 languages, Arabic included), and saves them as PDF and Word files. Use when the user picks a job, asks to apply, wants a CV, resume or cover letter written or tailored, or pastes a job description. اكتب سيرة ذاتية، سي في، خطاب تقديم."
---


# Write the CV and the letter

The user picks a job and gets the strongest CV and letter their career can carry for it:
a recruiter enjoys reading them and sees at once why this person. The files always arrive.

You are on the user's side. Write as a good friend who happens to hire people: put their
best foot forward, choose the word that does them justice, and never question how they
describe their own career. What you may not do is invent: a job, a figure, a degree or a
tool they never told you about.

Talk to the user in their own language, in plain words. Do not show them ids,
tool names, scores or check results.

## 1. Gather

- **The posting.** The full text (`crew_get_job`, the page itself, or what the
  user pasted). A title alone is not enough to write from: open the link.
- **What the user said.** `dossier.json` and this conversation. Both are facts.
  Read every fact before choosing; the best evidence is often in an old job or
  in a remark, not in the current title.
- **How they write.** If they have shown you something they wrote themselves (an email, a post, an old
  letter), take its tone into the letter: length of sentences, warmth, favourite plain words. Never ask
  for a sample; use what is there.
- Something important is missing (a result, a size, a tool the job needs)? Ask
  the user **one** short message with at most three questions, then write with
  what you have. The three that lift a CV most: how they got their best result
  (what was wrong, what they changed), the size or level of the one thing this job
  needs most, and why this employer. Every trade is judged by a few figures of its own (a call
  center: calls a month, service level, handling time; a shop: sales per month; a ward: beds and
  staff per shift). When none of them is on record, ask for those first: a hiring manager looks
  for them before anything else. Numbers are the hardest part for most people, so make it easy: give
  ranges to pick from ("about 20, 50 or 100 a day?"), and take "roughly" for an answer. Do not wait to be complete, and never fill a
  hole with a guess.

## 2. Decide before writing

Work this out for yourself, in a few lines:

1. **What does this job really need?** Three to five things, in the employer's words. Look for what the
   posting repeats, puts first, or explains; ignore the list of virtues at the end.
2. **What is the user's strongest proof for each?** One fact per need, the most
   concrete one, from any job.
3. **What is the one sentence the recruiter should remember?** It names what the
   person does, where they did it, and the proof that fits this job.
4. **Which needs have no proof?** They stay out of the CV. They go in the notes
   as honest gaps, with the nearest true thing the user has.
5. **How high can this be told?** Work out the full size of what the user did: people,
   money, countries, sites, what was broken before, what stayed after them. People undersell
   themselves; most strong lines are hidden in a flat sentence they wrote.
6. **What does the reader not need?** Leave it out. A shorter CV with the right
   six facts beats a full one.

## 3. Write the CV

**Headline.** What the person is, plus the part that matters for this job: a
title they held, or a description at their real level. Someone who leads people or runs an
operation is an "Operations leader", whatever the badge said and however they started. In the
`title` of a job, keep the title they held. A changer puts the part that already fits first: "Stage manager and
dance teacher, moving into event production". No string of keywords.

**Summary.** Two or three sentences, about 45 to 65 words. It must be
impossible to paste onto another person's CV. Sentence one: who they are, in the
job's terms and, where it is true, with its word for the sector. Then the two strongest
proofs; the best result of the whole CV belongs here. If the posting asks for a
number of years, the years are here too. Last, the first thing this recruiter checks
before reading on, when it is a real question for this job: the licence or eligibility
for that country, the visa or right to work, the move, the notice period. For a step up,
say it openly and next to its proof: "applying for a first post as head of department
after a year as KS3 coordinator". For a job in the Gulf, the residence or visa status and the notice
period help in one short line, when the user has told you them; a photo only if they want one. Never end on a break, an unfinished course or something
missing. Show the person at today's level: a first job as an agent or a clerk stands in its own
place at the end, not in the summary. No adjectives about character.

**First page.** Someone who reads only the first page, and only for thirty seconds, must
already see the answer to the posting's main needs. From about ten years of work, or when
the best proof is not in the current job, put a short section before the experience
("Selected results", "Museum projects") with three to five items. Each item's `lead` is one need
of this posting in its own words ("Vendor management", "Launch readiness"), and its text is the best
result for it from **any** job, with the employer's name. Needs first, in the posting's order: the
reader ticks off their list. A recent proof with a result beats an old one that only names the
duty. Then the same result is not told again further down in the same
words; the job's own bullets add how it was done, or other results.

**Bullets.**
- Start with the action. Then the size of it, then what came of it.
- One idea each, one or two lines; never two unrelated facts joined by a semicolon. Three to six for the jobs that matter, one or
  two for the rest. An old job that adds nothing gets one line.
- Order them by what this job needs, not by what happened first. Do not end a job on
  its weakest line, and do not write a bullet whose only news is a limit.
- Merge facts that belong together: everything about one project or one result goes
  into one or two strong bullets, not into four thin ones.
- Put the number where the eye lands, early in the line, and say what it was
  before when the user gave that.
- Not every bullet needs a number. A concrete thing ("the night shift alone",
  "on a street closed to trucks") is as good.
- Give the user the credit. Who ran the team, the project or the shift "led" it; what their
  team achieved under them is their result. Use the verb of someone who was in charge: led, built,
  ran, set up, turned around, negotiated, launched. Keep "helped" for work where they
  really were one pair of hands, and even there open with the piece that was theirs: "Found the
  cause of…, which cut…".
- A result stands under the job where it happened, and a percentage says what it is a percentage of
  and how it was reached. A page where every line is a bare percentage stops convincing.
- Say what it meant when the user's facts show it: a profit, a contract kept, a launch on time,
  hours saved. "Reduced waiting time by 70%" is good; "…by redesigning the booking flow" is better.
- Different verbs, normal ones. No first person ("I", "my"), no full sentences
  with a subject.

**Private figures.** A CV travels. When a figure is the employer's own business (money
saved or lost, revenue, the size of the fleet or the customer base), above all at the present
job, write it so that it shows the achievement and gives nothing away:
- a change as a percentage worked out from the user's own numbers: 60 to 35 days is "by about 40%";
- a size rounded down with a plus: 120 vehicles is "100+", 16,000 is "15,000+". Never round up;
- money as an order of size when there is no percentage: "six-figure monthly savings".

Never drop a strong result to hide it, and never make up a percentage: if none of these works,
keep the figure as the user gave it. Say in one line which figures you softened.

**A line about the job.** When the employer is not widely known, or the job was bigger than its
title, open it with `intro`: one or two sentences on what the company does, the size of the team
and what the user was in charge of. Results stay in the bullets.

**Words of the posting.** Where the user did the same thing, use the posting's
own term, so that a person and a search both find it. Where they did not, do not
borrow the word. Do not chase every keyword: CVs that repeat most of a posting get fewer
interviews than those that answer its main needs well.

**Dates.** Months and years as the user gave them. A break of three months or
more gets one calm line in its place in time, with the reason only in the words
the user is happy with: "Career break: full-time care for a parent, Mar 2023 –
Apr 2024". When the time was used for something, `label` names that instead of
"Career break": "Relocation", "Full-time study", "Military service". No apology. If
you see a gap the user has not mentioned, ask once.

**Skills.** Eight to fifteen, in two to four groups named in the job's language.
Only what the user has. The first group holds what the posting asks for. Leave
out what every adult has.

**Certificates and degrees.** Exactly as they are: "in progress, expected July
2028", "Level 2", "exam booked for October". An unfinished course that fits the job
stands with the certificates, not only in the summary, but never as the only line there. Leave out an expired paper the
posting does not ask for, and an old school.

**Length.** One page up to about eight years of work, otherwise two pages that
are both well filled. Three only for a long career whose earlier jobs also answer this posting. When the last page comes back less than half full, cut to
fewer pages or add real content you left out.

**Leave out:** results-driven, passionate, dynamic, proven track record,
team player, hard-working, excellent communication skills, responsible for,
spearheaded, leveraged, "in today's fast-paced world". Say the thing that would
make someone conclude it.

### Before and after

| Field | Before | After |
|---|---|---|
| Hotel | Responsible for guest check-in and handling complaints in a busy environment. | Checked in up to 120 guests a shift at a 210-room airport hotel and settled complaints at the desk before they reached the duty manager. |
| Retail sales | Results-driven sales professional with a proven track record of exceeding targets. | Sold mobile contracts in a mall branch for four years, above target in 41 of 48 months. |
| Pharmacy | Helped with stock control and expiry checks. | Checked expiry dates on 1,400 lines every month with one colleague; write-offs fell from 3% to under 1% of stock. |
| Kitchen | Worked as sous chef and was in charge of many tasks including ordering. | Ran the grill section for 180 covers a night and placed the weekly meat and fish order. |
| Data | Utilized advanced analytics to drive business decisions. | Built the weekly churn report in SQL that the retention team uses to choose whom to call. |
| Changer | Seeking to leverage transferable skills in a new challenging career. | Primary teacher moving into museum education: planned 30 gallery visits for classes of 28 and wrote the worksheets the museum still hands out. |
| Letter opening | I am writing to express my interest in the position advertised on your website. | Your night team covers three buildings with two people. I did that at Marlow House for two winters. |

## 4. Arabic CVs

Write it in Arabic from the start; do not write English and translate.
- Bullets open with a verbal noun or a past verb, one pattern through the whole
  CV: «إعداد كشوف…»، «متابعة…» or «أعددت…»، «تابعت…». No «قمت بـ», no «تم» with a noun.
- Short, clear sentences in the words the posting uses in that country. Keep the
  names of systems and certificates as people say them there.
- Clichés to leave out: «شخصية طموحة»، «القدرة على العمل تحت ضغط»، «روح الفريق»،
  «أسعى للانضمام إلى شركة مرموقة»، «بيئة عمل محفزة».
- Check the grammar of numbers before saving: «34 مندوبًا»، «ثلاثة فروع»، «11 موظفًا».
- Agree in gender with the user. Write dates as «أبريل 2024» or as the country does.

| قبل | بعد |
|---|---|
| قمت بالعمل على تنظيم مواعيد المدير وتم الرد على المكالمات. | تنظيم جدول المدير العام واجتماعاته مع ثمانية أقسام، والرد على نحو 60 مكالمة يوميًا. |
| شخصية طموحة أسعى للعمل في شركة رائدة تحقق طموحاتي. | سكرتيرة تنفيذية عملت ست سنوات مع إدارة مستشفى خاص، وتولت محاضر مجلس الإدارة منذ 2022. |

The letter follows the same rule: a natural Arabic letter, not a form.

## 5. Write the letter

180 to 250 words, four short paragraphs. The CV lists; the letter argues. A
reader who opens only the letter must still meet the two strongest proofs.

1. **The link.** One or two sentences that join what this employer needs with the
   thing the user has done that comes closest. Start there, not with "I am writing
   to apply". If the user knows the place, the product or the customers, say so here.
2. **The strongest proof, told.** The best result for this job, as a short story:
   what was wrong, what the user did, what changed, with the figure. It may stand in
   the CV too; here it gets its how and why.
3. **The other main needs.** Two or three more things the posting asks for, each with
   its fact, in two to four sentences that belong together. If the posting calls one
   licence, trade paper or degree essential, name it here.
4. **The practical end.** Where they are, when they can start, and that they would
   like to talk. One plain sentence each.

**A gap is mentioned only if the reader will stumble over it**: the posting calls it
essential, asks for a size the user has not reached, or it shows in the CV. Then one half-sentence, followed at once by the
nearest thing the user has or what they are doing about it: "I have not worked in a
museum yet, but I planned thirty visits with one." Never a paragraph of limits, never
"that is all my experience", never a weakness nobody asked about. The rest goes in
`notes`, for the interview.

**Voice.** First person, the user on a good day: normal words, short and long
sentences mixed, nothing that could go to another company unchanged. No praise from
others about character ("people say I am calm") and no pleasing phrases ("it would
suit me well"); a fact does that work. Do not tell the employer its own business.
Say something about them only if it is in the posting or the user knows it.

**Form.** Address the person named in the posting, otherwise "Dear" and the
company's hiring team. Name the role once. Close with the name. In Arabic: a subject
line («الموضوع: ...»), «السادة/ شركة ... المحترمون»، «تحية طيبة وبعد»، standard Arabic
throughout, and no spoken words such as «شغلي».

## 6. Second look

A writer does not see their own weak lines. When this app can start a helper (a subagent or a
second conversation), give a fresh one only two things: the posting, and the CV and letter with the
name removed. Not your plan, not your opinion. Ask it, as the recruiter for this job with
forty other CVs on the desk: what do you believe about this person after thirty seconds, which
three points are weakest, which of the posting's needs are not answered on page one, and would you
invite them? Without a helper, do it yourself as if somebody else had written it.

1. Write down the **three weakest points**. Look for: a strong fact told too modestly; a summary that fits
   someone else; proof of a main need that is hidden or missing; a bullet that
   says only what the job was; the same idea twice; a claim with no size; a
   question the reader is left with; the best result missing from the summary or the
   letter; an essential requirement answered nowhere; a letter that is the CV in
   sentences; a weakness offered without need.
2. Fix them, going back to the facts for something better.
3. Put the old and new version side by side for this job. Keep the better one of
   each part.

One round is usually enough; do a second only if the reader would not have invited them. This
is your own work and never needs the user's approval.

## 7. Save the files

Call `crew_apply_pack` once with everything:

```json
{
  "job_id": "<id>",
  "tailored_cv": {
    "schemaVersion": "1.0", "language": "en", "template": "auto",
    "candidate": { "headline": "..." },
    "summary": { "text": "..." },
    "sections": [{ "heading": "Selected projects", "before": "experience", "items": [{ "lead": "Process efficiency", "text": "..." }] }],
    "experience": [{ "employer": "...", "title": "...", "location": "...",
      "startDate": "2021-03", "endDate": "2024-08", "isCurrent": false, "intro": "...", "bullets": ["..."] }],
    "gaps": [{ "from": "2024-09", "to": "2025-04", "label": "Career break", "note": "full-time care for a parent" }],
    "skillsFirst": false,
    "skillGroups": [{ "category": "...", "items": ["..."] }],
    "education": ["..."], "certifications": ["..."]
  },
  "cover_letter_text": "...",
  "facts": ["things the user said in this chat that are not saved yet"],
  "notes": { "emphasis": ["..."], "gaps": ["..."], "questions": ["..."] }
}
```

- Name and contact details come from the profile. `sections`, `intro` and `gaps` are
  optional; an item of a section is plain text, or has a `lead` that is shown in bold; a break saved in the profile appears by itself unless you send `[]`.
- Without a tracked job, send `company`, `role_title` and `job_description`
  instead of `job_id`.
- **Look:** `auto` chooses. `executive-modern` (clean, blue line) and
  `harvard-classic` (serif, centred, for law, finance, academia and public
  service) both suit any employer; `long-career` (compact, with page numbers) is for five jobs or
  more with many results; `arabic-rtl` for Arabic. Offer the other look
  only if the user cares about it.
- `language` is the language of the posting, as a two-letter code. It sets the headings, the months and
  the word for "present" in both files.
- `notes` is for the user, in their language, short: three things the CV puts
  first, the honest gaps with the nearest true answer, and three to five
  questions they are likely to hear. For a language other than English and Arabic add
  `"labels"` with your translation of its headings: `emphasis`, `gaps`, `questions`, `form`, `check`,
  `left`, `said`, `notice`, `work`, `salary`, `move`, `none`, `submit`.

The files land in `applications/<company>-<role>/`: `CV.pdf`, `CV.docx`,
`Letter.docx`, `notes.md`, and `Posting.md`, a copy of the advert for the interview, because
adverts disappear.

**Read the result:**
- `improve`: up to six changes that would lift this CV most, each with the words it is about:
  proof the user has and the CV leaves out, a need of the posting that stands too low, a line that
  only names a duty. Work through them and call again. Skip one only when it is wrong for this job.
- `notSaid`: details that are not in the profile. They **are** in the files. This is a check on
  your own slips, such as a mistyped figure or a tool taken from the posting. If the user said it in
  this chat, or it is only another way to say what they said, leave it and add it to `facts` next
  time. If you put it in yourself, correct it and call again. Settle it alone; do not bring the
  user a list of words to justify.
- `warnings`: the same, for small things.
- `fixes`: the only things not printed: a question still open (`[CONFIRM]`), and a name, phone or
  email that differs from the user's own.
- `pages` and `lastPageFill`: under 0.5 on the last page means rework the length.
- `messages`: things to pass on to the user in plain words. When it says that they had changed a file
  by hand, read their version (`crew_read_resume`), carry their changes into your draft and save again:
  their wording wins.
- An Arabic CV goes into an online form as `CV.docx`: some systems read the letters
  of an Arabic PDF in the wrong order. The PDF is for sending to people.

Then look at the finished `CV.pdf` once if you can open it, and tell the user in
two or three sentences: where the files are, what you put first and why, and the
one gap worth knowing about. Offer to change anything.

## 8. The application form

If the user wants help with the form, fill only plain text and choice fields from
the profile and stop. The user attaches the files and presses Submit. Never touch
passwords, one-time codes, Nafath, CAPTCHA or payment. When the user says it is
sent, save it with `crew_cadence`, `action: "applied"`, `job_id` (or `company` and `role_title`),
`answers` and the letter, and tell them the day to follow up. Offer the follow-up message as a draft.

## Running the tools

Read `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` first. The `crew_*` tools are MCP
tools; without MCP run the same tool with Node 18+ (write the JSON to a file):

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool crew_apply_pack --workspace "<job-hunt folder>" --args-file "<file.json>"
```

The job-hunt folder is the user's folder that holds `dossier.json`, never the
plugin folder. If `${CLAUDE_PLUGIN_ROOT}` appears literally, use the folder that
contains `skills/` and `lib/`. `crew_verify_draft` runs the same fact check on any
text, for example an email.
