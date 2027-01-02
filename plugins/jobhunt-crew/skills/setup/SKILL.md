---
name: setup
description: "Reads a person's CV and learns what they want, in one short message, then goes straight to finding jobs. Use when someone sends or attaches their own CV or resume (Word, PDF, photo, pasted text, LinkedIn export) or tells their work history without asking for anything else, wants to start their job search from scratch, or when no profile is saved yet. دي السي في بتاعتي، هذا السي في حقي، هاي سيرتي الذاتية، خلينا نبدأ من الأول."
---


# Setup: read the CV, ask once, start searching

The user should feel that they sent a CV and got jobs back.

## 1. Read what they gave

Read the file yourself: Word, PDF, picture, pasted text, LinkedIn export. If your app cannot open a
Word file, `crew_read_resume` can (the file must be in the job-hunt folder). If a PDF or picture will
not open, ask for a paste. Several sources: use them all, newest wins.

Take everything: contact details, every job with its **months**, what they did, every number, tools,
studies, certificates, languages. Copy numbers and names exactly. Nothing is too small to keep.

Whatever the CV or the user says is true. Do not read facts back to be approved.

## 2. Ask once

One friendly message, five things at most. Skip whatever the CV or the chat already answered; if nothing is missing, ask
nothing. Say they can skip any of it.

1. What work do you want? Offer two or three titles that fit their CV.
2. Where: which cities or countries, and is remote or hybrid fine?
3. The least pay you would accept (optional, stays on your computer).
4. Your nationality, and where you may already work or need a visa (many adverts, above all in the Gulf,
   take certain nationalities only). Notice period, if any, and whether they would move.
5. Anything you refuse: companies, fields, shifts, travel.

**No CV, or one with titles only?** Then there is nothing to write from yet, and five questions are too few. Ask for the
jobs first (where, as what, from when to when), then for each of the last two or three jobs the line of its trade from
this table, and for studies, certificates and languages. Two or three short messages are fine; take "roughly".

### What each trade is judged by

| Trade | Ask for |
|---|---|
| Hotel, front desk | rooms and stars, check-ins a shift, system used, cash handled, nights alone |
| Restaurant, kitchen | covers or tables a shift, station, team, orders and stock, hygiene certificate |
| Shop, sales | sales or target a month and how often met, customers a day, size of the shop, till and stock |
| Call center, support | calls or chats a day, handling time, satisfaction score, system, team size if they lead |
| Software, data | what it does and for how many, traffic or volume, speed before and after, what they built alone, on-call |
| Accounting, finance | days to close, companies and branches, invoices a month, audit adjustments, system, returns they file, team size and since when |
| Nursing, care | beds or patients a shift, ward, licence and until when, procedures, staff led |
| Trades, maintenance | kind and number of machines or sites, faults a week, licences, what broke less after them |
| Driving, warehouse | vehicle class, kilometres or drops a day, orders or pallets a shift, accidents, system |
| Teaching | ages and class size, subjects, results or progress, what they made for the school |
| Office, HR | people or managers served, hires or files a month, system, what became faster |
| Projects, construction | value and size of the project, people and contractors, on time or not, their part |
| Leading anything | people, sites, budget, what it was like before and after, since when |

In the same message, mention what looks odd in the CV once, in a line, as a statement and not a sixth
question: a missing date, a gap, two jobs that overlap. They may explain it or not.

> قريت السي في بتاعتك، شغل مرتب. عشان أدوّر صح محتاج أعرف كام حاجة، واللي مش عايز تجاوب عليه قول "عدّي":
> 1. تحب تكمّل محاسب، ولا كمان مراجع حسابات؟
> 2. القاهرة بس، ولا فيه مدن تانية، والشغل من البيت ينفع؟
> 3. أقل مرتب تقبله كام؟
> 4. جنسيتك إيه، ومعاك إقامة في بلد تاني؟ وفترة الإنذار قد إيه؟
> 5. فيه شركات أو مواعيد مش عايزها خالص؟
>
> وملحوظة: مافيش تاريخ نهاية لشغلك في شركة النيل. لو فاكره ابعتهولي.

If they skip something, carry on without it and do not ask again until a job really depends on it.
If they already asked for something specific, such as jobs in Dubai, do that first and ask after.

## 3. Save it

Run `crew init` for the job-hunt folder if `.crew/` is not there. Then write `dossier.json` in that
folder yourself, in this shape. Text in
`<...>` says what goes there. Leave out any field you do not know: never fill a hole with a guess. If the file already exists, add to it and keep what is there.

```json
{
  "schemaVersion": "1.0.0",
  "candidate": {
    "name": "", "email": "", "phone": "", "location": "",
    "currentTitle": "", "summary": "",
    "linkedin": "", "github": "", "website": "", "links": [ { "label": "", "url": "" } ],
    "nationality": "", "workAuthorization": "<in their words>", "noticePeriodDays": "<number, only if they said it>"
  },
  "employers": [
    { "id": "emp_01", "name": "", "title": "", "location": "",
      "startDate": "<YYYY-MM>", "endDate": "<YYYY-MM>", "isCurrent": false }
  ],
  "gaps": [ { "from": "<YYYY-MM>", "to": "<YYYY-MM>", "note": "<what they said, or empty>" } ],
  "claims": [
    { "id": "C-01", "employerId": "emp_01", "category": "general", "text": "<one thing they did, as written>",
      "metrics": ["<each number with its unit>"], "tools": [], "status": "VERIFIED" }
  ],
  "projects": [ { "name": "", "text": "<what it is, for whom, what came of it>", "link": "", "year": "<number>" } ],
  "degrees": [ { "degree": "", "field": "", "institution": "", "startYear": "<number>", "year": "<number>", "grade": "", "thesis": "" } ],
  "certifications": [ { "name": "", "issuer": "", "year": "<number>" } ],
  "skills": { "general": [] },
  "preferences": {
    "titles": [], "countries": ["<two-letter code>"], "cities": [], "workModes": ["<remote | hybrid | onsite>"],
    "fields": [], "refuses": [],
    "salaryFloors": [ { "amount": "<number>", "currency": "", "period": "<month | year>", "place": "" } ],
    "noticePeriod": "<their words>", "relocation": "<their words>", "workRights": [ { "country": "<two-letter code>", "status": "" } ],
    "languages": [ { "name": "", "level": "<their words, or A1 to C2>" } ]
  },
  "facts": [ "<anything else they said that a CV, a letter or a form may need>" ]
}
```

- `startDate` and `endDate` are `YYYY-MM`. Use `YYYY` when only the year is known. The current job has
  `isCurrent: true` and no `endDate`. A missing date stays missing.
- Two roles at one employer are two entries. When they did not say which duty belongs to which, save the duties under
  the later role; the CV may show both as one job with the promotion named.
- Informal work (a family shop, helping an uncle, no contract) is a job like any other: say it in the title only if they
  do, and never ask for papers.
- Every claim names the `id` of the job it belongs to. Volunteering and freelance work get an entry of their own; something they
  made without an employer goes in `projects`.
- One claim for each thing they did, with all its numbers in `metrics`. `status` is always
  `VERIFIED`. The ids are for the engine only.
- A gap is three months or more between jobs. Save it even with no explanation.
- One salary floor for each place or currency they name. No amount given means an empty list.
- `refuses` holds their own short words: a company, a field, night shifts, travel.

Check that the file is valid JSON and that every job, number and date in the CV is in it. Fix it
quietly if not.

## 4. One short summary, then search

Three or four lines: who they are, what you are looking for, where, what you will avoid. End with one
"anything wrong?" and do not wait for the answer: carry on with `find-jobs` in the same turn, and put
these lines above the first jobs you show. This is the only time they see what you understood, so do
not skip it, even when the CV came in the middle of something else. If they correct something later,
change it and carry on.

> You're a customer support lead with 6 years in telecom, Arabic and English. I'm looking for team lead and supervisor jobs in Riyadh and Jeddah, from 9,000 SAR, no night shifts. Anything wrong? I've started searching.

## Engine

Speak and act by `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md`. Call the `crew_*` tools directly when the
session has them, otherwise run them from the shell (`crew tool list` shows every argument). Where
`${CLAUDE_PLUGIN_ROOT}` appears as plain text, use the folder that holds `skills/` and `lib/`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <crew_tool_name> --workspace "<job-hunt folder>" --args-file <file.json>
```
