---
name: career-advisor
description: "End-to-end deterministic career advisory skill covering A-H role evaluation, ATS readability checks, safe LaTeX CV export, outcome analytics and upskilling, global offer comparison and EN/AR contract red flags, draft-only emails and pitches, and interview prep with debriefs and ICS calendar export."
---


# Career Advisor — End-to-End Deterministic Advisory Skill

This skill orchestrates the full zero-fabrication JobHunt Crew v0.5.0 career advisory toolkit using local files only. Every external submission remains strictly human-authorized, and unverified `[CONFIRM]` facts never enter outbound artifacts.

## 1. Role Evaluation (Sections A–H)
- Run `crew evaluate --url <url> | --file <path> | --text <jd>` (or MCP `crew_evaluate_role`).
- Reviews archetype, requirement-to-evidence matrix, seniority strategy, FX-normalized compensation, verified tailoring angles, STAR+R matches, legitimacy signals (Zero Age Penalty), and Go/No-Go recommendation.
- Unconfirmed `[CONFIRM]` claims are quarantined from evidence.

## 2. Truthfulness-Gated ATS Check & Safe LaTeX CV Export
- Run `crew cv ats-check --dossier <path> [--jd <path|text>] [--artifact <path>] [--lang en|ar]` (or MCP `crew_ats_check`).
- Scores 0–100 across single-column structure, optional PDF/DOCX/HTML/TXT text-layer round-trip inspection, verified-only JD keyword coverage, quantification ratio, voice cleanliness, and Arabic RTL integrity.
- Export Overleaf/pdflatex-ready single-column `.tex` (6th CV format) via `exportDocumentsWithCache({ formats: ['tex'] })` or `DocGenerator.renderLatexCv`. Arabic/RTL emits a safe XeLaTeX `polyglossia`/`bidi` preamble with `-no-shell-escape` instructions.

## 3. Zero-Token Career Intelligence & Upskilling
- Run `crew analytics <patterns|calibrate|upskill|salary-gap|velocity|summary> [--json] [--out <path>]` (or MCP `crew_career_analytics`).
- Reads local Wave 0 outcome events only; reports cohort sizes (`n`) and abstains (`insufficientData: true`) when `n < 5`.
- Score calibration is strictly advisory and never auto-mutates weights.
- Upskilling briefs rank missing JD skills from actual postings and never auto-add skills to `dossier.json`.

## 4. Global Offer Advisor & EN/AR Contract Red Flags
- Use MCP `crew_offer_advisor` (or `crew offer-review`) to normalize total compensation across currencies, compare offers side-by-side (Year 1 vs steady-state vs downside, with automatic Saudi `KsaOfferCalculator` enrichment), generate honest negotiation scripts, and scan EN/AR contracts for risky clauses including non-compete duration (KSA Art. 83), IP overreach, clawbacks, unilateral pay cuts, and passport/Iqama retention.
- Always display: *"Informational checklist only — not legal advice."*

## 5. Draft-Only Formal Email & Proactive Pitch
- Use MCP `crew_draft_email` to generate recruiter/referral/direct application emails or unposted-role proactive pitches.
- Strictly draft-only: zero mail transport or network sending.
- Every draft passes `ClaimVerifier` and `VoiceHumanizer`; verification failures or `[CONFIRM]` leaks withhold the body (`blocked: true`).

## 6. Full Interview Suite
- Run `crew interview <plan|debrief|redflags|ics>` (or MCP `crew_interview_suite`):
  - `plan`: day-by-day prep schedule bound exclusively to verified STAR+R stories.
  - `debrief`: locked `.crew/interview-debriefs.json` persistence with corrupt-file preservation and sparse-evidence abstention (`n < 2`).
  - `redflags`: EN/AR JD, notes, and informational repost-signal checklist.
  - `ics`: strict RFC 5545 `.ics` file with CRLF endings, UTF-8-safe 75-octet folding, CR/LF injection stripping, strict ISO timestamps, and `https://`-only URLs.
