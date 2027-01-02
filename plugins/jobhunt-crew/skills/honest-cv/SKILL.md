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
  needs most, and why this employer. Every trade is judged by a few figures of its own: they stand in the
  table "What each trade is judged by" in `skills/setup/SKILL.md`. When none of them is on record, ask for those
  first. Give ranges to pick from ("about 20, 50 or 100 a day?"), and take "roughly" for an answer. Do not wait
  to be complete, and never fill a hole with a guess.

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
7. **Which format carries this career?** Ask the tool: `crew_list_cv_templates` with
   `dossier_path: "dossier.json"` and the job's `title`, `location` and `language`. Its `recommendation` reads the
   years, the level, the field and the country, and says: `level`, `pages`, `order` of the sections, `front` (what
   stands before the experience), and `jobs` with the number of bullets each job deserves. Write to that plan.
   It is advice: you know the person better, so change what does not fit (`level`, `order` and `pages` in the CV), and
   a wish of the user always wins.

## 3. Write the CV

**Headline.** It must be believable beside the last job title, which the reader meets a moment later. Start from that
title or its real level, then the field and the strongest proof: "Senior accountant, deputy to the finance manager",
"Receptionist with Opera and three languages". "Leader" is right for somebody who leads people, or when the user wants
it, and then the proof stands beside it. In the `title` of a job, keep the title they held, and nothing else:
a promotion goes into `intro` ("Promoted from Accountant in April 2019"). A changer puts the part that
already fits first: "Stage manager and dance teacher, moving into event production". No string of keywords.

**Summary.** Two or three sentences, about 45 to 65 words. It must be
impossible to paste onto another person's CV. Sentence one: who they are, in the
job's terms and, where it is true, with its word for the sector. Then the two strongest
proofs; the best result of the whole CV belongs here. If the posting asks for a
number of years, the years are here too. Last, the first thing this recruiter checks
before reading on, when it is a real question for this job: the licence or eligibility
for that country, the visa or right to work, the move, the notice period. For a step up,
show the proof of the next level ("leads three accountants and runs the department when the manager is away");
name the step itself only where the reader would ask, as in a first post as head of department. For a job in the Gulf, the residence or visa status and the notice
period help in one short line, when the user has told you them; a photo only if they want one. Never end on a break, an unfinished course or something
missing. Show the person at today's level: a first job as an agent or a clerk stands in its own
place at the end, not in the summary. No adjectives about character.

**The level decides what is proof.** Find the person's row, and ask only for what belongs to it:
nobody asks a student for a team size, or a director for the number of emails answered.

| Level | The summary says | A bullet says | Before the experience |
|---|---|---|---|
| First job | what they studied or can do, the best thing they made or ran, when they can start | what they did, for how many, what came of it; study, clubs and side jobs count in full | education and two or three projects |
| Specialist | trade and years, the hardest thing they do well, the result others rely on | the work, its size, how they did it better | skills or licences where the employer checks them first |
| Manager | what they lead (people, sites, budget), the change under them, how they lead | what was wrong, what they changed, what the team reached | three to five results |
| Senior leader | the size they answer for, the turnaround or growth, whom they report to | the decision, its scale, the outcome years later | three to five results, one of them about people |

| Level | Summary, first sentence | Bullet |
|---|---|---|
| First job, biology | Biology graduate who ran a six-week water survey of nine ponds and presented it to the town council. | Trained four volunteers to take samples, so that all nine ponds were measured on the same day. |
| First job, shop | School leaver with two summers at a garden centre, trusted with the till from the third week. | Served about 80 customers a day in the spring season and restocked the plant tables before opening. |
| Specialist, dental | Dental hygienist with eight years in family practices, 12 patients a day, many of them anxious children. | Brought missed check-ups down by a third with a reminder call the afternoon before. |
| Specialist, logistics | Customs clerk who clears 60 shipments a week for food importers, 98% of them on the first try. | Wrote the checklist for chilled goods that cut port storage from four days to one. |
| Manager, hotel | Housekeeping manager for 240 rooms and 32 people, with guest scores up from 7.9 to 8.8 in two years. | Redrew the floor plan by lift instead of by number, which gave each pair two rooms more a day. |
| Manager, software | Engineering manager of three teams, who took releases from monthly to daily without adding people. | Moved on-call from two tired seniors to a rota of nine, and night alerts fell by 70%. |
| Senior leader, schools | Education executive answering for 14 schools and 900 staff, all 14 out of deficit within three years. | Closed two half-empty sites and moved every pupil within 5 km, with the parents' council on board. |
| Senior leader, industry | Plant director who doubled output on the same floor and reports to the owners. | Put 40% of the investment budget into one line; it now earns half of the profit. |

Scope, result, how: in that order of weight for leaders, and in the reverse order for a first job,
where the how is the proof. Someone between two rows gets the higher one when the facts carry it.

**First page.** Someone who reads only the first page, and only for thirty seconds, must
already see the answer to the posting's main needs. From about ten years of work, or when
the best proof is not in the current job, put a short section before the experience
("Selected results", "Museum projects") with three to five items. Each item's `lead` is one need
of this posting in its own words ("Vendor management"), and its text is the best result for it from **any** job. Name the
employer only where it is not the current one; the same name in brackets five times is clutter.

**Proof stands under its job.** The results section repeats the best of the jobs in a few words; it never replaces a
job's own lines. A strong figure is said once at the top and once under its job, not a third time: the room belongs to
another proof. Every required thing and main duty the user has done is said under the job where it happened, and those
lines come first there. A current job whose bullets lack the posting's main duties reads as if they were never done.

**Bullets.**
- Start with the action. Then the size of it, then what came of it.
- One idea each, one or two lines; never two unrelated facts joined by a semicolon. Three to six for the jobs that matter, one or
  two for the rest. An old job that adds nothing gets no bullets: the last jobs without bullets stand in
  one line each, with employer and dates.
- Order them by what this job needs, not by what happened first. Do not end a job on
  its weakest line, and do not write a bullet whose only news is a limit.
- Merge facts that belong together: everything about one project or one result goes
  into one or two strong bullets, not into four thin ones.
- Put the number where the eye lands, early in the line, and say what it was
  before when the user gave that.
- Not every bullet needs a number. A concrete thing ("the night shift alone") is as good.
- Give the user the credit. Who ran the team, the project or the shift "led" it; what their
  team achieved under them is their result. Use the verb of someone who was in charge: led, built,
  ran, set up, turned around, negotiated, launched. Keep "helped" for work where they
  really were one pair of hands, and even there open with the piece that was theirs: "Found the
  cause of…, which cut…".
- A result stands under the job where it happened, and a percentage says what it is a percentage of
  and how it was reached. A page where every line is a bare percentage stops convincing.
- Say what it meant when the user's facts show it: a profit, a contract kept, a launch on time,
  hours saved. "Reduced waiting time by 70%" is good; "…by redesigning the booking flow" is better.
- Say what, not only when: "connected invoicing to ZATCA in 2023" leaves the reader asking for the part the user had, the
  volume or the effect. Ask for it. Small tasks (counting stock, answering the phone) go last in a leader's job, or out.
- Different verbs, normal ones, and no first person.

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
borrow the word. Do not chase every keyword: answer the main needs well.

**Dates.** Months and years as the user gave them. A break of three months or
more gets one calm line in its place in time, with the reason only in the words
the user is happy with: "Career break: full-time care for a parent, Mar 2023 –
Apr 2024". When the time was used for something, `label` names that instead of
"Career break": "Relocation", "Full-time study", "Military service". No apology. If
you see a gap the user has not mentioned, ask once.

**Skills.** Eight to fifteen, in two to four groups named in the job's language; up to twenty-five in four or five
groups for software, data and engineering, where the reader looks tools up. Only what the user has. The first
group holds what the posting asks for. Leave out what every adult has.

**Languages.** They come from the profile by themselves, as the last row of the skills. Place them yourself, as a
group or in the headline, when the posting asks for them. Always with the level in the user's words or A1 to C2, since
that is what the reader looks for: "English (good; audit meetings and all email)". When the posting wants "excellent" and
the user said "fair", leave the level as it is, add what they do with it, and tell them about the gap in `notes`.

**Certificates and degrees.** Exactly as they are: "in progress, expected July
2028", "Level 2", "exam booked for October". A licence the employer checks goes near the top; a course certificate
stands at the end with the studies. An unfinished course that fits the job
stands with the certificates, not only in the summary, but never as the only line there. Leave out an expired paper the
posting does not ask for, and an old school.

**Length.** The plan from the tool says how many pages this career and country deserve; fill them well. When the
last page comes back less than half full, cut to fewer pages or add real content you left out.

**Special cases.**
- *Change of field:* a section before the experience with the two or three things that are already
  the new job, whichever job they come from; the dated list stays complete below.
- *Own projects* without an employer go in a "Projects" section, never as a job.
- *Freelance or project work:* one job for the whole time ("Freelance photographer, 2019 – today"), and the best
  projects with the client's name, or its kind when it is private, in a "Projects" section.
- *Nursing, care, trades, driving:* licence number, class and validity belong in `certifications`; they are printed near the top.
- *Academic and medical:* grants, publications, teaching and talks each get a section, newest first, authors as printed.
- *Public service:* full dates, grade or rank, and the exact name of each authority.
- *Creative work:* the link to the portfolio in the contact line, and three to five named works first.

**Leave out:** results-driven, passionate, dynamic, proven track record,
team player, hard-working, excellent communication skills, responsible for,
spearheaded, leveraged, "in today's fast-paced world". Say the thing that would
make someone conclude it.

### Before and after

| Field | Before | After |
|---|---|---|
| Hotel | Responsible for guest check-in and handling complaints in a busy environment. | Checked in up to 120 guests a shift at a 210-room airport hotel and settled complaints at the desk before they reached the duty manager. |
| Retail sales | Results-driven sales professional with a proven track record of exceeding targets. | Sold mobile contracts in a mall branch for four years, above target in 41 of 48 months. |
| Software | Worked on backend microservices using Go, Kafka and Kubernetes. | Replaced a nightly import with a Kafka consumer in Go: 3 million events a day, each visible in under two minutes instead of six hours. |
| Accounting | Responsible for month-end closing and reconciliations. | Cut the month-end close of two companies from 12 working days to 5 by moving accruals ahead and reconciling the bank daily. |
| Data | Utilized advanced analytics to drive business decisions. | Built the weekly churn report in SQL that the retention team uses to choose whom to call. |
| Changer | Seeking to leverage transferable skills in a new challenging career. | Primary teacher moving into museum education: planned 30 gallery visits for classes of 28 and wrote the worksheets the museum still hands out. |
| Letter opening | I am writing to express my interest in the position advertised on your website. | Your night team covers three buildings with two people. I did that at Marlow House for two winters. |

## 4. Arabic CVs

Write it in Arabic from the start; do not write English and translate.
- Send `candidate.name` and `location` in Arabic too. When the spelling of the name is not sure, ask once how they write
  it; names of companies as they write them themselves, with the Latin name in brackets where it helps.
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

| المستوى | أول جملة في الملخص | نقطة من الخبرات |
|---|---|---|
| أول وظيفة، محاسبة | خريجة محاسبة أعدت دفاتر جمعية خيرية صغيرة طوال عام، ونال مشروع تخرجها تقدير ممتاز. | تسجيل نحو 40 فاتورة شهريًا ومطابقتها مع كشف البنك، بلا فروقات عند المراجعة السنوية. |
| متخصص، صيانة | فني تكييف بخبرة تسع سنوات، يتولى صيانة 300 وحدة في ثلاثة مجمعات سكنية. | خفض الأعطال المتكررة إلى النصف بجدول تنظيف ربع سنوي للمرشحات. |
| مدير، مطاعم | مدير مطعم يقود 28 موظفًا، رفع متوسط المبيعات اليومية بنسبة 22% خلال عام واحد. | إعادة توزيع نوبات المطبخ، فانخفض زمن إعداد الطلب من 18 دقيقة إلى 11 دقيقة. |
| قيادي، رعاية صحية | قائد تنفيذي مسؤول عن خمسة مستشفيات و1,800 موظف، ويرفع تقاريره إلى مجلس الإدارة. | توحيد المشتريات بين المستشفيات الخمسة، وتوجيه الوفر إلى افتتاح قسمين جديدين للطوارئ. |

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
3. Keep the better version of each part. One round is usually enough. This is your own work and never needs the
   user's approval.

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
    "level": "manager", "pages": 2,
    "skillGroups": [{ "category": "...", "items": ["..."] }],
    "education": ["..."], "certifications": ["..."]
  },
  "location": "Riyadh, Saudi Arabia",
  "cover_letter_text": "...",
  "facts": ["things the user said in this chat that are not saved yet"],
  "notes": { "emphasis": ["..."], "gaps": ["..."], "questions": ["..."] }
}
```

- Name, contact details, links and languages come from the profile. `sections`, `intro` and `gaps` are
  optional; an item of a section is plain text, or has a `lead` that is shown in bold; a break saved in the profile appears by itself unless you send `[]`.
- Without a tracked job, send `company`, `role_title` and `job_description`
  instead of `job_id`.
- **Look and order:** `auto` chooses both from the career; leave `level`, `pages` and `order` out unless the choice
  was wrong or the user wants something else. `order` is a list of `summary`, `results` (your sections with
  `before`), `experience`, `projects`, `sections`, `education`, `certifications`, `skills`. A section called "Projects" or
  "Portfolio" finds its place by itself. The looks: `first-job`, `hands-on` (trades, shops, hospitality, care),
  `harvard-classic` (law, finance and public service, managers included), `executive-modern` (all other managers),
  `minimal-clean` (specialists), `board-brief` (executives), `long-career`, `jake-engineering` (technical),
  `academic-medical`, and `arabic-rtl`,
  which takes the order and colour of the look that fits. Offer another look only if the user cares about it.
- `language` is the language of the posting, as a two-letter code. It sets the headings, the months and
  the word for "present" in both files.
- **Two languages for one job:** call it twice with the same company and role. The second set is saved beside the
  first (`CV-ar.pdf`, `notes-ar.md`); nothing is replaced.
- The letter gets its date, and a subject line and sign-off where the country expects them, unless you wrote them.
- `notes` is for the user, in their language, short: three things the CV puts
  first, the honest gaps with the nearest true answer, and three to five
  questions they are likely to hear. For a language other than English and Arabic add
  `"labels"` with your translation of its headings: `emphasis`, `gaps`, `questions`, `form`, `check`,
  `left`, `said`, `notice`, `work`, `salary`, `move`, `none`, `submit`.

The files land in `applications/<company>-<role>/`: `CV.pdf`, `CV.docx`, `Letter.pdf`,
`Letter.docx`, `notes.md`, and `Posting.md`, a copy of the advert for the interview, because
adverts disappear.

**Work through the answer.** Start with `table`: one row for each thing the posting asks for, required first.

- `shown`: done. `sayAlso` gives the posting's own word for something the CV calls by another name; put it beside,
  if it is true.
- `known`: the user told you this, and the CV leaves it out. Use the quoted fact, best in an experience line.
- `topOnly`: stands in the summary or the results, and not under the job where it happened. Say it there too.
- `level`: the language is there, below the level asked, or without one. Write the true level; ask when none is known.
- `skillsOnly`: stands in a list without proof. Move it into the line of the job where it was used.
- `saidNo`: the user said they do not have it. Do not ask again; it is an honest gap.
- `nowhere`: nobody has said anything about it. Pick at most three that matter most for this job and ask about them
  in **one** message ("Have you used X, even a little?"). What the user does not have stays out of the CV: never
  write it in because the posting wants it. Leave the rest, and tell the biggest gap in `notes`.
- `notCompared`: written in the other language; look yourself. `years`: what the dates show against what is asked.

Then the rest, and save again:
- `improve`: changes that would lift this CV or letter most, each with the words it is about. Skip one only when it
  is wrong for this job.
- `notPrinted`: saved things this CV leaves out. Fine when it is your choice.
- `notSaid` and `warnings`: details the profile does not hold. They **are** in the files. This is a check on your own
  slips, such as a mistyped figure, a tool taken from the posting or a result nobody told you. If the user said it in
  this chat, or it only says the same in other words, leave it and add it to `facts`. Otherwise correct it. Settle it
  alone; do not bring the user a list of words to justify.
- `fixes`: the only things not printed: a question still open (`[CONFIRM]`), and a name, phone or
  email that differs from the user's own.
- `format.reason`: tell the user in one sentence, in their language, why the CV looks as it does.
- `messages`: pass them on in plain words. When the user had changed a file by hand, read their version
  (`crew_read_resume`), carry their changes into your draft and save again: their wording wins.

`crew_ats_check` reads the finished file back as an applicant system does. Call it once at the end and settle what it
lists under `problems`. An Arabic CV goes into an online form as the Word file; the PDF is for sending to people.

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
