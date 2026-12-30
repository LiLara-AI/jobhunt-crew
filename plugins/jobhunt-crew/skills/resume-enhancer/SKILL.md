---
name: resume-enhancer
description: "Benchmarks your existing CV or Master Dossier against target role descriptions, flags missing quantifiable impact signals, and gathers unverified metrics strictly through [CONFIRM] checkpoints before handing off to honest-cv and humanize-cv. Triggers on enhance resume, benchmark cv, resume audit, missing metrics, strengthen resume, تحسين السيرة الذاتية, مقارنة السيرة بالوظيفة, تقوية السيرة."
---


# Resume-Enhancer — Evidence Benchmark & Impact Gap Audit

Use this skill when the candidate has an existing CV, resume, or Master Dossier
and wants to strengthen its alignment with one or more target job descriptions
without fabricating a single metric, credential, title, or accomplishment.

English triggers: `enhance resume`, `benchmark my CV`, `audit my resume`,
`find missing metrics`, `compare resume against JD`.
Arabic triggers: `تحسين السيرة الذاتية`, `مقارنة السيرة بالوظيفة`,
`تقوية السيرة`, `تدقيق السيرة الذاتية`.

## Core Guardrails

1. **Zero Fabrication**: Never invent percentages, revenue figures, headcounts,
   timelines, tools, certifications, or titles. Missing numbers become explicit
   `[CONFIRM]` prompts for the candidate to answer.
2. **Dossier-First Grounding**: Anchor every existing strength to a verified
   claim tag (`[C-xx]` / `[CLM-xxx]`) from `dossier.json`. Unconfirmed facts
   remain quarantined until the candidate approves them.
3. **Human Voice, Zero Filler**: Keep concrete verbs, role-relevant nouns, and
   measurable outcomes. Flag vague adjectives and generic filler phrases and
   hand finished prose to `humanize-cv` for bilingual anti-AI verification.
4. **Local State Only**: Keep all audit notes and updated claims inside the
   local workspace. Never send candidate data to external databases.

## 5-Step Benchmark Workflow

### Step 1 — Load Candidate Evidence & Target Descriptions
- Read the candidate's `dossier.json` (or existing resume via `crew_read_resume`)
  and one to three representative target job descriptions.
- Separate verified claims (`status: "VERIFIED"`) from pending items
  (`status: "CONFIRM"`).

### Step 2 — Extract Role Requirements & Signal Gaps
- Group recurring requirements from the target job descriptions into:
  - Core competencies and bilingual EN/AR domain terms
  - Tooling, platforms, and standards
  - Scope indicators (budget, scale, reliability, delivery cadence, team size)
- Map each requirement to one of three states:
  - `Covered`: backed by a verified dossier claim
  - `Under-evidenced`: work happened, but scope or outcome lacks a metric
  - `Gap`: no matching evidence recorded yet

### Step 3 — Run `[CONFIRM]` Clarification Gates
- For each `Under-evidenced` or `Gap` item, ask concise, concrete questions
  (one concise batch or one turn at a time):
  - "In your role at `<Employer>`, did you measure the baseline and result for
    `<initiative>`? Share exact figures or mark as qualitative only."
  - "Which tools or standards from `<JD cluster>` have you used directly in
    production?"
- First create/record a pending claim entry in `dossier.json` with
  `status: "CONFIRM"` (because `crew_confirm_claims` only verifies existing
  claim IDs and does not invent new ones).
- Then mark confirmed answers `VERIFIED` through `crew_confirm_claims`
  (CLI: `crew claim confirm`) **only after** the candidate explicitly verifies
  the exact wording.

### Step 4 — Rewrite Checkpoints (No Silent Inflation)
- Draft improved bullets strictly from verified facts and newly confirmed
  answers. Keep authorship qualifiers (`helped`, `supported`, `co-led`) intact.
- Run deterministic claim verification via `crew_verify_draft`
  (CLI: `crew claim verify`) to block any metric inflation, polarity flip, or
  unverified tool insertion.

### Step 5 — Hand Off to `humanize-cv` & `honest-cv`
- Pass verified bullets to `humanize-cv` (`crew_humanize_cv` with
  `mode: "analyze"` then `mode: "verify"`) to remove synthetic phrasing while
  preserving exact numbers and tags.
- Hand the clean, verified dossier to `honest-cv` for role-specific tailoring,
  blind review, and Stage 7 apply-pack generation (human always clicks Submit).

## Running Without MCP

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" claim verify --dossier dossier.json --draft "<draft>" --json
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" humanize-cv --draft "<draft>" --mode analyze --json
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" json-resume export --out resume.json --workspace "<workspace>"
```

Read `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` before modifying any dossier or draft.
