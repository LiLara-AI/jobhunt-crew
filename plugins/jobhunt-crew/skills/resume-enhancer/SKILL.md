---
name: resume-enhancer
description: "Looks at the user's present CV against the jobs they want, says what is strong, what is missing and what to ask, and collects the missing facts. Use for: review my CV, enhance resume, benchmark my CV, what is missing in my CV, strengthen resume, تقييم السيرة الذاتية، تقوية السيرة، مقارنة السيرة بالوظيفة."
---


# Review a CV and find the missing facts

1. **Read** the CV (`crew_read_resume` or `dossier.json`) and one to three postings
   for the kind of job the user wants. Without postings, ask which job they want.
2. **Say what you see**, as a recruiter for that job would, in plain words: the two
   strongest things, the three weakest, and what the first third of page one tells
   a stranger. Judge with the guide in `skills/honest-cv/SKILL.md`.
3. **Find the holes.** For each main need of the job: is there proof, is it there but
   thin, or is there none? Thin proof is where questions pay off. `crew_ats_check` with the user's file
   and the posting says whether the file can be read and which of the posting's terms stand in it.
4. **Ask** the user one short message with at most five concrete questions:
   - First job: "Which project are you proud of, who was it for, and what came of it?" "Which grade or comment did it get?"
   - Specialist: "How many … a day/week/month?" "What was it before?" "Who used it?"
   - Manager: "How many people and sites?" "What was it like when you took over, and when you left?"
   - Senior leader: "Which revenue or budget, in which countries?" "Which decision of yours changed the most?"
   - "The posting asks for X. Have you used it, even a little?"
   Offer ranges, and accept "I don't know". Do not suggest an answer they might
   simply agree to.
5. **Save** what they say in `dossier.json` as facts with `status: "VERIFIED"`; the
   user is believed and confirms nothing twice. Use `[CONFIRM]` only for a question
   that is still open or for imported data marked unconfirmed; it never goes into a CV.
6. **Go on** to `honest-cv` and write the new version for a job they choose.

Never invent a figure, a tool, a title or a certificate, and never write one into the
CV because the posting asks for it. Wording is another matter: tell what they did at its full strength.

Read `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` first. Without MCP, call the tools with
`node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <name> --workspace "<job-hunt folder>" --args '<json>'`.
