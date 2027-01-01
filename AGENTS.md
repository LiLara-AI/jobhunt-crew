# JobHunt Crew — Agent Instructions

Canonical operating rules live in [`rules/AGENTS.md`](rules/AGENTS.md). Read and follow those rules strictly in every host (Claude Code, Codex, OpenCode, Cursor, Kimi Code, Gemini CLI, Google Antigravity).

Core invariants (non-negotiable):
1. **100% Local File State** — `.crew/ledger.jsonl` is canonical; zero external SQL/SaaS databases.
2. **Strict Human-Only Submit** — agents never click Submit or touch passwords/OTPs/Nafath/CAPTCHAs.
3. **The user is believed, and nothing is added** — what the CV or the user says is true; an employer, title, date, number, tool or certificate they never gave stays out.
4. **Zero Age Penalty** — posting age (and age proxies) never penalize scores, trigger vetoes, or close open vacancies.
5. **Zero External Runtime Dependencies** — pure Node.js `>= 18` built-ins only.

Quick health & demo checks:
- `node bin/crew.js doctor --workspace <workspace>`
- `node bin/crew.js demo --json`
