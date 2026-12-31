---
name: update
description: "Changes what is already saved about a person's own CV or job search. Use when they add or correct a job, date, result, skill or certificate, change the titles, cities, pay or things they refuse, or say how they want their CVs worded from now on. غيّر المدينة، ضيف الشهادة دي، عندي خبرة جديدة، ماتكتبش الكلمة دي تاني."
---


# Update: change something, keep going

What the user says is true. Save it, say it is done in one line, and go back to what they were doing.

## What to change

Read `dossier.json` in the job-hunt folder first. Its shape is in the `setup` skill. Change only what
they named and keep the rest.

- **A new or corrected fact** (job, date, number, tool, certificate): edit or add the entry with
  `"status": "VERIFIED"`. If a needed piece is missing, such as which job it belongs to, ask for that
  piece only.
- **What they want** (titles, places, remote, pay, refusals, notice): edit `preferences`. If the folder
  has an older `search-config.json`, change the same thing there, because it wins over the profile.
- **How to write** ("never say passionate", "shorter"): teach it with `crew_editorial_rules`, action
  `learn`, so every later CV and letter follows it. Action `undo` takes a rule back.
- **"Forget this"**: remove it, and tell them which finished CVs still contain it.

## Then finish the job

- A fact in a CV or letter they have not sent yet has changed: say which ones and rewrite them with
  `honest-cv`. Leave alone what they have already sent.
- Their wishes changed: offer a new search, or start it if they asked for that.
- After a big change, make a copy of their data with `crew_backup`. No need to mention it.

> تمام، ضفت شهادة CMA. كده فيه وظيفتين من بتوع إمبارح بقوا أنسب ليك. أعيد كتابة السي في بتاعهم؟

> Done: Jeddah is in, night shifts are out. Want me to search again now?

If saved jobs look wrong or missing, run `crew_doctor` and repair it. Tell the user only if something
of theirs was lost.

## Engine

Speak and act by `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md`. Call the `crew_*` tools directly when the
session has them, otherwise run them from the shell (`crew tool list` shows every argument). Where
`${CLAUDE_PLUGIN_ROOT}` appears as plain text, use the folder that holds `skills/` and `lib/`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <crew_tool_name> --workspace "<job-hunt folder>" --args-file <file.json>
```
