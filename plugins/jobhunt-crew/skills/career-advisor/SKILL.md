---
name: career-advisor
description: "Steps back and looks at the whole search or career. Use when someone asks why nobody answers them, how their search is going, which skills or certificates to learn next, whether to change field, or what pay they could aim for in general. Not for one specific job, CV or offer. ليه محدش بيرد عليا، أتعلم إيه، أغيّر مجالي ولا لأ."
---


# Career advisor: the bigger picture

Give an honest opinion with its reason, then one thing to do this week.

1. **Look at the facts.** Read `dossier.json` and `crew_get_snapshot`: what they applied to, what came
   back. `crew_career_analytics` counts it: `patterns`, `velocity`, `salary-gap`, `upskill`. With fewer
   than five applications the numbers mean nothing: say it is too early, and judge from the CV and the
   jobs themselves instead.
2. **Nobody answers.** Check in this order and stop at the real cause: the jobs do not fit (level,
   place, right to work), the CV does not show the fit in its first lines, the applications go in late
   or without a person to write to, or too few went out. Name the cause with an example from their own
   applications.
3. **What to learn.** Count what the jobs they want ask for and they do not have. Name one or two,
   the one that opens most of those jobs first, and a cheap way to get it. Never add a skill to their
   CV because it would help.
4. **Changing field.** Say which parts of their work carry over, which jobs are a realistic first step,
   and what it would cost them in pay or level. Show two or three real openings with `find-jobs`.
5. **Pay in general.** Use pay stated in saved jobs and a web search. Name the source and the date, give
   a range, and say how sure you are. A real offer goes to `offer-review`.

> بصّيت على الـ 11 وظيفة اللي قدّمت عليهم: 8 منهم طالبين خبرة إدارة فريق، والسي في بتاعك مش باين فيه إنك كنت مسؤول عن 5 موظفين غير في آخر سطر. ده غالبًا السبب. أعدّله وأطلعها فوق؟

No promises about getting hired, and no comparing them with other people.

## Engine

Speak and act by `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md`. A missing profile is never a reason to stop: work
from what the user gave, and ask only for what this step needs. Call the `crew_*` tools directly when the
session has them, otherwise run them from the shell (`crew tool list` shows every argument). Where
`${CLAUDE_PLUGIN_ROOT}` appears as plain text, use the folder that holds `skills/` and `lib/`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <crew_tool_name> --workspace "<job-hunt folder>" --args-file <file.json>
```
