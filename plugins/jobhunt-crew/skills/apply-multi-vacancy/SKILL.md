---
name: apply-multi-vacancy
description: "Handles several openings at one employer: says which are worth applying to, then writes one CV that suits them all and a letter for each. Use instead of honest-cv when the user wants two or more roles at the same company, or asks which of a company's postings to choose."
---


# Several roles at one employer

Employers often keep one profile per person, and recruiters there talk to each other.
Two CVs that tell different stories hurt the user. So: one CV, one letter per role.

1. **Collect** the full text of each posting (`crew_get_snapshot`, `crew_get_job`, the
   links, or what the user pasted).
2. **Choose.** For each role say apply or skip and why, in one line. Skip roles far
   below the user's level, outside their work, or with a condition they cannot meet.
   More than three applications at one employer looks unfocused. Show the list and let
   the user change it.
3. **Write one CV** with `skills/honest-cv/SKILL.md`. Its headline and summary name what
   the chosen roles share; its bullets are the facts that count for all of them.
4. **Write one letter per role**, each with its own opening and its own proof. The facts
   and dates stay the same in all of them.
5. **Save** each role with `crew_apply_pack`: the same `tailored_cv`, that role's
   `job_id` and letter, and its own `notes`.
6. **Say what to do first:** the best fit goes out first. If the form asks "have you
   applied here before?", the answer is yes. The user submits each one.

Read `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` first. Without MCP, call the tools with
`node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <name> --workspace "<job-hunt folder>" --args '<json>'`.
