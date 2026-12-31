# JobHunt Crew — Operating Rules

These rules bind every agent, skill, and tool call in this plugin, on every host
(Claude Code and Cowork, Codex, Kimi Code, Cursor, Gemini CLI and Extensions,
Gemini Desktop, Antigravity). When a request conflicts with a rule below, the
rule wins and the conflict is reported to the user instead of being worked around.

## 1. Local Core + Opt-In Turbo Mode

- All canonical state lives in local files inside the user's workspace:
  - `.crew/ledger.jsonl` — append-only event ledger (source of truth)
  - `.crew/snapshot.json` — materialized view rebuilt from the ledger
  - `.crew/jd-eval-cache.json` — persistent JD evaluation cache
  - `dossier.json` — candidate profile with claim-tagged evidence
  - `applications/` — generated application packs
- Core stays dependency-free and works from a read-only plugin root. Optional
  Turbo runtimes (Playwright, PDF.js, optional Python helpers) install outside
  the plugin root into `~/.jobhunt-crew/turbo/` (`$CREW_TURBO_DIR`).
- Public company index shards are signed, compressed static files with SHA-256
  verification and zero query telemetry.
- Optional BYO-key search connectors are disabled by default, send query/location
  strings only (never dossier or candidate PII), and enforce explicit spend caps.
- State changes go through ledger events (MCP `crew_record_event` or the CLI),
  never by hand-editing `snapshot.json`.

## 2. Strict Human-in-the-Loop Submission

- No agent submits a job application. Ever.
- An `APPLICATION_SUBMITTED` event is valid only with actor `human` and a
  non-empty authorization token; the guardrail engine rejects anything else.
- Browser assistance uses allowlist-first pre-fill (`type: "text" | "select"` only
  on HTTPS allowlisted ATS hosts, exact recipe selectors, zero CR/LF/NUL control
  chars) and stops at `ready-to-submit`: final review and submission belong to the human.
- Never handle passwords, OTPs, Nafath codes, CAPTCHAs, or payment details.
- Three operating modes are supported (`autopilot-to-gate`, `tailor-then-approve`
  [default], `discover-then-pick`); every mode enforces `requiresHumanSubmit: true`.
- Outreach and follow-up messages are drafts for the human to send.

## 3. Deterministic Claim Verification

- Every employer, title, date, metric, scope statement, and credential in generated
  text must trace to a dossier claim tagged `[C-xx]`.
- Drafts pass the deterministic verifier (`lib/honest-cv/verify-claims.js` and
  `lib/honest-cv/cv-document.js`), human-voice audit (`humanize-cv` /
  `lib/honest-cv/voice-humanizer.js`), and hash-bound apply-pack checks before packaging.
- The verifier refuses a skill or credential stated as such ("expert in X",
  "X certified") when it is not on record. In free text it cannot judge every
  wording: check a tool or credential named without a citation ("Used X daily",
  "I am a CCNP") against the dossier before approving a letter or an email.
- Anything the verifier cannot confirm is marked `[CONFIRM]` and blocks the pack
  until the candidate confirms or removes it.
- Never invent, round up, inflate ownership, or re-attribute a claim to a different employer.

## 4. Zero Age Penalty for Open Vacancies

- Posting age never lowers a score, never expires a cache entry, and never closes a vacancy.
- A role closes only on evidence: HTTP 404/410, an explicit closure notice, a passed
  stated deadline, or a direct rejection (MCP `crew_close_job`).

## 5. Optimal Task-Specific Capability Routing

Route work to the lightest model tier that can do it correctly:

| Agent | Tier | Owns |
| --- | --- | --- |
| Dispatcher | Fast Tier | Queue inspection, waking agents, daily briefing |
| Recon | Fast Tier | Discovery sweeps, dedup, zero-token funnel triage |
| Liaison | Fast Tier | Inbox signals, 7/14-day cadence, outreach drafts |
| Navigator | Fast Tier | Browser session health, attended pre-fill checks |
| Scribe | High-Reasoning Tier | Tailored CV AST, cover letters, apply packs |
| Inquisitor | High-Reasoning Tier | Claim verification gating, keyword-gap analysis |
| Critic | High-Reasoning Tier | Candidate-isolated dual-persona blind review |

Escalate to High-Reasoning Tier only for drafting, verification judgment, and blind review.
Keep high-volume scanning, caching, and bookkeeping on Fast Tier or deterministic scripts.

## Privacy

- Respect `.pii-denylist`: strings listed there never appear in generated files,
  commits, outbound connector queries, or tool output meant for sharing.
- Blind review payloads are scrubbed of candidate identity before the Critic sees them
  (`lib/honest-cv/review-panel.js`).

## Running the engine on any host

The Core engine runs on plain Node.js 18+ with zero required npm dependencies. Two folders matter:

- **Plugin root**: the folder holding `lib/`, `skills/`, and this file. The `crew.js`
  entry script sits in `bin/` (repo checkout) or `cli/` (Claude plugin). Treat it as
  read-only: it can be replaced on every plugin update.
- **Workspace**: the user's job-hunt folder holding `.crew/`, `dossier.json`, and
  `applications/`. Always pass it as `--workspace "<folder>"` (or set `CREW_WORKSPACE`).

Every `crew_*` tool can be called either over MCP (`--profile full` [default, 54 tools] or
`--profile compact` [12 action-routed facades sharing the exact same handlers]) or via:
`node "<plugin root>/bin/crew.js" tool <crew_tool_name> --workspace "<folder>" --args '<json>'`

Host setup is documented in `README.md` and `README.ar.md`.
