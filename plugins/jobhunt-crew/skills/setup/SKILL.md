---
name: setup
description: "Onboards a new JobHunt Crew workspace one question at a time: reads the resume, drafts claims to confirm, and writes the local profile and search settings. Use to set up or onboard JobHunt Crew, and before any other JobHunt Crew skill when the folder has no dossier.json yet."
---


# Setup — JobHunt Crew Onboarding

Use when the user wants to start, set up, initialize, or onboard JobHunt Crew,
or when no `dossier.json` / `.crew/` exists in the workspace yet.

## Rules for this skill

- Ask exactly one question per turn. Wait for the answer before continuing.
- Never invent profile facts. Quote the resume back when suggesting titles.
- Everything is written locally. Nothing leaves the workspace.

## Steps

1. **Check the workspace.** Run `crew doctor` (or MCP `crew_doctor`).
   Note whether `.crew/ledger.jsonl`, `dossier.json`, and `.pii-denylist` exist.
   If the workspace is already initialized, ask whether to resume or rebuild.
2. **Get the resume.** Ask for a resume file path or pasted text, one question only.
   Read the file yourself, or with `crew_read_resume` (`.docx`, `.txt`, or
   `.md`, and the file must be inside the job-hunt folder). The engine cannot
   read a PDF: read it yourself if your app can open PDFs, otherwise ask the
   user to paste the text. Parse employers, titles, dates, and measurable
   outcomes into draft claims.
   Never fall back to example or template data.
3. **Suggest titles.** Present Lateral, Stretch, and Pivot title options, each tied
   to a quoted resume line. Let the user keep, drop, or add titles.
4. **Locations.** Ask country first, then cities (two separate turns). Include
   Remote as an explicit option.
5. **Work mode and salary floor.** Ask allowed modes (on-site, hybrid, remote),
   then the salary disclosure policy: leave blank if optional, mandatory-only
   number, or negotiable placeholder. Store the floor privately in the dossier.
6. **Authorization and notice.** Ask work authorization status and notice period
   as plain facts, with no recommendation attached.
7. **Knockouts.** Ask which sectors, companies, or conditions are hard exclusions.
   Job scoring drops excluded companies and excluded sectors (a posting is
   dropped only when its title or company name contains the sector word, so
   store short plain terms such as `tobacco`). The seniority floor is not a
   cut-off: scoring treats it as the level the user is aiming for and ranks
   closer roles higher, so record the level they actually want. A sector that
   shows only in the description, and any other condition, is not scored:
   tell the user you apply those yourself when you triage.
8. **Boards, operating mode, and watchlist.** Confirm which boards to sweep
   (21 ISO-2 countries plus 5 public remote APIs are indexed via
   `crew discover boards`), which operating mode to use (`autopilot-to-gate`,
   `tailor-then-approve` [default], or `discover-then-pick` — human submit is
   always required), and which employers to watch even when they post rarely.
   Tell the user what these do: a watchlist employer scores higher, and the
   boards are your list for attended-browser sweeps. `crew discover sweep`
   covers the built-in employer list; `crew discover portal --url <https://...>`
   safely inspects corporate careers pages with SSRF guards and `robots.txt`
   compliance.
9. **Initialize.** Run `crew init` for the workspace (it creates `.crew/` and
   `.pii-denylist` only), then write the profile to `dossier.json` yourself, in
   the exact shape of `templates/CareerDossier.example.json` in the plugin root
   (read it first for the field names, which are the only ones the engine
   reads; never copy its example values): `candidate`,
   `employers[]`, and `claims[]` with `id` (`C-01`, `C-02`, ...), `employerId`
   matching an employer `id`, `text`, `metrics[]`, `tools[]`, and `status`.
   Write every claim with `"status": "CONFIRM"`. Never omit `status`: a claim
   without it counts as verified. Set `candidate.salaryFloor.disclosurePolicy`
   to exactly `leave_blank_if_optional`, `mandatory_only`, or
   `negotiable_placeholder`; any other value states the floor outright as the
   salary answer in packs.
   Read each claim back to the user. For the ones they confirm, call
   `crew_confirm_claims` (or `crew claim confirm --id <ids>`). Unconfirmed claims
   fail draft verification, so do not skip this, and never
   confirm a claim the user has not approved in this conversation.
   Write `search-config.json` as well, with exactly these keys: `targetTitles`
   (array), `targetLocations`
   (`{ "countries": [], "cities": [], "workModes": [] }`), `knockouts`
   (`{ "excludedCompanies": [], "excludedIndustries": [], "seniorityFloor": "" }`),
   `watchlist` (array), `jobBoards` (array). Job scoring reads all of them
   except `workModes` and `jobBoards`, which are kept for your own triage.
10. **Verify and hand off.** Re-run `crew_doctor`, replay the ledger with
    `crew ledger replay`, and summarize: claims stored, titles and
    cities targeted, knockouts recorded, and the next suggested action
    (usually a first discovery sweep).

## Running the engine

Read the operating rules in `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md` first; they
override this skill.

The steps name `crew_*` tools. Call them as MCP tools when this session has
them. Otherwise run the same tool through the bundled CLI (Node 18+):

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <crew_tool_name> --workspace "<job-hunt folder>" --args '<json arguments>'
```

- `crew <command>` in this skill means
  `node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" <command> --workspace "<job-hunt folder>"`.
- The job-hunt folder is the user's folder that holds `.crew/` and `dossier.json`
  (in Cowork, the folder the user connected). Never use the plugin folder: it
  can be read-only and is replaced on every update.
- `crew tool list` prints every tool and its arguments. For long or quoted
  JSON, write it to a file and pass `--args-file <path>` instead of `--args`.
- If `${CLAUDE_PLUGIN_ROOT}` appears literally (hosts other than Claude), use
  the plugin root instead: the folder that contains `skills/` and `lib/`.

## Tool reference

- MCP: `crew_doctor`, `crew_read_resume`, `crew_confirm_claims`,
  `crew_record_event`, `crew_get_snapshot`
- CLI: `crew init`, `crew doctor`, `crew claim confirm`, `crew ledger replay`
