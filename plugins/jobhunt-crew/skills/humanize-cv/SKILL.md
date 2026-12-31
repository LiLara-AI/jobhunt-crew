---
name: humanize-cv
description: "Makes an existing CV or letter, English or Arabic, read as if a person wrote it, without changing a fact. Use for: humanize my CV, remove AI tone, make this sound human, polish the wording, تحسين صياغة السيرة الذاتية، إزالة أسلوب الذكاء الاصطناعي، صياغة طبيعية."
---


# Make the wording natural

The user has a text and likes its content but not its sound. Change the wording,
never the facts: numbers, dates, names, shared work and negatives stay as they are.

1. Read the whole text aloud in your head. Mark what no one would say: stacked
   adjectives, "leveraged", "spearheaded", "passionate about", three-part lists
   everywhere, every bullet built the same way, sentences that fit any company.
   In Arabic: «قمت بـ», «تم» with a noun, «شخصية طموحة», phrases that sound translated.
2. Rewrite those parts with ordinary verbs and concrete nouns. Shorten before you
   decorate. CV bullets stay without a subject; a letter may say "I".
   Keep real terms of the trade ("leveraged buyout", "pipeline", "serverless").
3. Compare with the original line by line: same figures, same dates, same "helped",
   same "not". `crew_humanize_cv` with `mode: "verify"`, `text` and
   `candidate_rewrite` points out what changed by accident; `mode: "analyze"`
   lists worn phrases (27 English and 14 Arabic patterns). Both are advice.
4. Give the user the finished text, and in one line what you changed most.

If the text lacks substance rather than style, say so and offer to rewrite it for a
job with `honest-cv`.

## Without MCP

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" humanize-cv --draft "<path>" --mode analyze --workspace "<job-hunt folder>" --json
```

Read `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` first.
