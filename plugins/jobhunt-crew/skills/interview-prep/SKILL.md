---
name: interview-prep
description: "Prepares a person for their own job interview: likely questions for that job, their own stories ready to tell, a practice interview one question at a time, questions to ask, and what to learn from one that just ended. Use when an interview is booked or likely, or someone wants to practise. عندي مقابلة بكرة، عندي انترفيو، درّبني على الأسئلة."
---


# Interview prep

How much time is left decides what to do. Tomorrow morning means the short version, now.

1. **Know the job.** Take the posting from the saved jobs (`crew_get_job`) or ask for it, read about the
   company on the web, and read `dossier.json`.
2. **Give them the page that matters**, right away: the 6 to 8 questions this job will most likely
   bring, their best true example for each, the one or two weak points someone will press on with an
   honest answer, and three good questions to ask back.
3. **Stories.** Each one: what was going on, what they had to do, what they did, what came of it, what
   they learned. Numbers exactly as they gave them. Something missing is a question to them, not a
   detail you add. If they want to keep a story, save it with `crew_interview_story`, action `add`.
4. **Practice.** Offer it. Ask one question at a time and wait. After each answer: what worked, the one
   thing to fix, and a better version in their own words. Then the next one. Start as the recruiter,
   then the manager. Practise in the language of the interview.
5. **Pay question.** Prepare one sentence with a range or "what is the budget?". Never give away their
   lowest figure unless they want that.
6. **Date and time known?** Make a calendar file with `crew_interview_suite`, action `ics`.

Afterwards: ask how it went, what was asked and what felt weak, save it (`debrief_record`), and offer a
thank-you message through `contacto`.

> مقابلتك بكرة الساعة 11، فده المهم بس: 6 أسئلة غالبًا هيسألوها، ومثال من شغلك لكل واحد. أصعبهم هيكون "ليه سبت الشغل بعد 8 شهور؟" وكتبتلك رد صريح وقصير. نجرّب سؤالين دلوقتي؟

Their number, title and dates in every answer match their CV. Never write them an answer that is not true.

## Engine

Speak and act by `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md`. A missing profile is never a reason to stop: work
from what the user gave, and ask only for what this step needs. Call the `crew_*` tools directly when the
session has them, otherwise run them from the shell (`crew tool list` shows every argument). Where
`${CLAUDE_PLUGIN_ROOT}` appears as plain text, use the folder that holds `skills/` and `lib/`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <crew_tool_name> --workspace "<job-hunt folder>" --args-file <file.json>
```
