---
name: humanize-cv
description: "Removes synthetic AI phrasing from English and Arabic CVs and cover letters using a two-pass workflow backed by fail-closed invariance verification via crew_humanize_cv. Triggers on humanize cv, sound human, remove AI tone, polish resume, تحسين صياغة السيرة الذاتية, إزالة أسلوب الذكاء الاصطناعي, صياغة طبيعية للسيرة."
---


# Humanize-CV — Bilingual CV Voice Polish & Fail-Closed Fact Gate

Use this skill when the user wants a CV, resume, bullet list, or cover letter to
read like natural human writing without changing a single verified fact, metric,
date, unit, qualifier, or claim tag.

English triggers: `humanize cv`, `humanize my resume`, `remove AI tone`,
`make this sound human`, `polish CV voice`.
Arabic triggers: `تحسين صياغة السيرة الذاتية`, `إزالة أسلوب الذكاء الاصطناعي`,
`صياغة طبيعية للسيرة`, `تعديل أسلوب السيرة`.

## Core principle: A CV is not a blog post

- Keep subjectless achievement bullets (`Led migration...`, `أدرت ترحيل...`).
- Keep parallel action verbs across bullets in the same role.
- Keep dense metrics, technical acronyms, date-range dashes (`2021–2024`), and exact JD keywords.
- **NEVER** inject first-person `"I"` into CV bullets, anecdotes, jokes, casual slang, personal opinions, or deliberate typos.
- Verb simplifications (`spearheaded` to `led`, `utilized` to `used`, `leveraged` to `used`) are **suggestions only**; the engine never mutates verbs automatically.
- Respect technical and finance terms such as `leveraged buyout`, `leveraged finance`, `serverless`, and `pipeline`.

## Two-pass workflow

### Pass 1 — Audit patterns & voice profile
Call MCP tool `crew_humanize_cv` with `mode: "analyze"`:
- Scans **27 English** and **14 Arabic** CV AI-writing patterns and calques.
- Returns the voice score, exact matches, suggestion-only verb swaps, and a lightweight style profile from the candidate's own prose.
- Show the flagged phrases and optional verb-swap suggestions to the user.

### Pass 2 — Rewrite & fail-closed invariance verification
1. For automatic safe cleanup (spacing, duplicate punctuation, repeated adjacent function words), call `crew_humanize_cv` with `mode: "polish"`.
2. When proposing a human-edited rewrite, call `crew_humanize_cv` with `mode: "verify"` passing both `text` (original) and `candidate_rewrite` (edited draft), plus `dossier_path` when available.
3. The gate is **all-or-nothing and fail-closed**: if ANY check fails, it rejects the whole rewrite and keeps the original text unchanged. Checked invariants include:
   - Non-empty output and no hidden zero-width or BiDi control characters.
   - Exact preservation of metrics, currency/scale suffixes, units, rates (`per minute` vs `per second`, `سنوياً` vs `شهرياً`), qualifiers (`nearly`, `at most`, `fewer than`, `تقريباً`, `نحو`), dates, claim IDs, and `[CONFIRM]` tags.
   - Temporal-metric bindings (no swapping May and June percentages).
   - Clause-level polarity (EN and AR, including repeated metrics across clauses).
   - Explicit and implicit negation or attempt scope (`did not`, `failed to`, `attempted to`, `missed` vs `met`, `لم`, `لا`, `لن`, `بدون`, `غير`, `تعذر`, `فشل`).
   - Dropped assist qualifiers (`helped`, `assisted`, `supported`, `participated`, `contributed`, `ساعدت في`, `ساهمت في`, `شاركت في`).
   - Role hierarchy, reporting direction, and fraction/proportion flips (`Deputy Head` vs `Head`, `عضو` vs `رئيس`, `a third` vs `most`).
   - Ungrounded newly appended clauses or content tokens.
   - Full `ClaimVerifier` pass whenever a dossier is available.

## Running without MCP

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" humanize-cv --draft "<path-or-text>" --mode analyze --workspace "<job-hunt folder>" --json
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" humanize-cv --draft "<orig>" --candidate "<edited>" --mode verify --workspace "<job-hunt folder>" --json
```

Read `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` first. Never soften, invent, or drop facts to pass a voice check.
