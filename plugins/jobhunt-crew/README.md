# JobHunt Crew

JobHunt Crew is a job-search helper that lives inside the AI app you already use: tell it what work you want, in your own words and language, and it finds jobs, tells you which ones suit you, and writes the CV and letter for each.

<p align="center">
  <img src="https://raw.githubusercontent.com/LiLara-AI/jobhunt-crew/main/docs/assets/banner.svg" alt="JobHunt Crew" width="100%">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.ar.md">العربية</a> · <a href="#install">Install</a> · <a href="LICENSE">MIT license</a>
</p>

---

## Just say it

There are no commands to learn. Send your CV, paste a link, or say what you need. Any language works.

| You say | You get |
|---|---|
| *"Here is my CV. Find me customer support work in Riyadh or remote."* | A few questions at most, then a list of open jobs, with the best ones first and why they suit you |
| *"دوّرلي على شغل محاسب في القاهرة"* | The same, in your dialect |
| A link or the text of a job | An honest answer: does it fit, what is missing, and anything in it that rules you out |
| *"Write me a CV for this one"* | A CV made for that job, as PDF and Word, and a letter |
| *"Anything new?"* | Jobs that opened since last time, and what is waiting for you |
| *"Why didn't you show me this one?"* and a link | The reason, the job saved, and that employer's whole board read from then on |
| *"I have an interview on Sunday"* | The likely questions, your own stories ready to tell, and practice |
| *"They offered 12,000, is that good?"* | What you would take home, what to watch for, and a polite message to ask for more |
| *"Nobody answers me"* | The most likely reason, and what to change |

## Where it looks

- **Employers themselves, about 80,000 of them.** It reads the job pages of companies, hospitals, schools and recruitment agencies, and asks large groups for your country only. In Saudi Arabia that is more than 900 employers and agencies.
- **Public job services** in Europe, North America and Asia, and the large remote-work boards.
- **The big job boards**, in a browser your AI app can drive: Google jobs, Bayt, GulfTalent, Naukrigulf, Tanqeeb and others open without an account. LinkedIn and Indeed need your own signed-in browser, and that is your choice: LinkedIn's rules do not allow automated reading.
- **Job alert mails** from LinkedIn, Bayt, Indeed and ten others, if you let it read them. It tells you which alerts to switch on.
- **What you already have:** a key for a job data service, or the results of any scraping tool, as a file.
- **The web**, through your AI app, for local boards and small employers.
- **Every job you show it teaches it.** The employer behind the link joins your own list, and the next search reads all its openings.

It reads each advert before showing it. You get the strong ones first, then those worth a look, and apart from them the ones with a condition you may not meet, in the advert's own words ("Saudi nationals only"). Nothing is hidden: a page in your folder has every job, with a filter.

## What it will and won't do

- **It believes you.** What your CV says and what you tell it is taken as true. You are not asked to approve your own history line by line.
- **It is on your side.** It tells your career at its full strength, calls you a leader if you lead, and never asks you to justify a word.
- **It is told not to make things up.** Your CV should hold what you did. The AI app writes it, and it can slip, so read your CV once before you send it.
- **It tells you what it could not search.** Some job sites block automatic reading or need you to sign in. It says which ones, so you can look there or paste a job from them.
- **You press Submit.** It never sends an application, an email or a message, and never asks for a password, a one-time code or a card number.
- **Old openings still count.** A job that is still open is never pushed down because it was posted long ago.
- **Your files stay in your folder.** There is no account and no server of ours. The AI app you use reads them the way it reads anything you send it, under its own privacy terms.

---

## Install

Click your app to expand the steps. In the steps below, `<plugin>` means the folder where you cloned this repo, and `<workspace>` means your job-hunt folder.

<details>
<summary><b>🟣 Claude Cowork</b> (easiest: no setup beyond installing)</summary>

<br>

**Option A: from the marketplace** (gets automatic updates)

1. Open **Customize → Plugins → + Add → Add marketplace**.
2. Enter `LiLara-AI/jobhunt-crew`, turn on **Sync automatically**, and click **Sync**.
3. Install **jobhunt-crew** from the marketplace.

**Option B: upload the plugin file**

1. Build it once from a clone: `node scripts/build-claude-plugin.js --zip` creates `dist/jobhunt-crew-plugin.zip`.
2. Open **Customize → Plugins → + Add → Upload a plugin** and choose that file.

**Then:** start a task, connect the folder you want your job files in, and say what you want: *"Here is my CV, find me a job"*. Nothing else to set up.

</details>

<details>
<summary><b>🟠 Claude Code</b> (terminal, VS Code, JetBrains, Desktop Code tab)</summary>

<br>

```bash
claude plugin marketplace add LiLara-AI/jobhunt-crew
claude plugin install jobhunt-crew@lilara-jobhunt
```

Open Claude Code **in your job-hunt folder** and say what you want: *"Here is my CV, find me a job"*.

Optional: register the MCP server so Claude can call the `crew_*` tools directly:

```bash
claude mcp add crew -e CREW_WORKSPACE=<workspace> -- node <plugin>/cli/crew-mcp.js
```

</details>

<details>
<summary><b>🔵 Claude Desktop chat</b> (tools only)</summary>

<br>

1. Clone this repo: `git clone https://github.com/LiLara-AI/jobhunt-crew.git`
2. Open **Settings → Developer → Edit Config** and add:

```json
{
  "mcpServers": {
    "crew": {
      "command": "node",
      "args": ["<plugin>/cli/crew-mcp.js", "--workspace", "<workspace>"]
    }
  }
}
```

3. Restart Claude. Ask *"call crew_doctor"* to check it's connected.

On Windows, use forward slashes in paths, for example `C:/Users/you/JobHunt`.

</details>

<details>
<summary><b>🟢 ChatGPT</b> (web or desktop, tools only)</summary>

<br>

ChatGPT only talks to MCP servers over HTTPS, so you run the server locally and open a tunnel to it.

1. Start the server. It prints a URL that contains a secret token:

```bash
node <plugin>/cli/crew-mcp.js --http --port 8787 --workspace <workspace>
```

2. Open a tunnel (any HTTPS tunnel works):

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

3. In ChatGPT, open **Plugins → Add → Add custom MCP server**:
   - **Connection:** Server URL `https://<tunnel-host>/mcp/<token>`
   - **Authentication:** No authentication
   - Tick the risk notice, then **Create as a plugin → Connect**.
4. In a chat, type `@` and pick your plugin, then ask *"call crew_doctor"*.

> 🔐 The token in the URL is the password. Anyone with the full URL can read and change your job-hunt data. Don't share it, and stop the tunnel when you're done. Use `--token <secret>` to keep the same URL across restarts. To remove the plugin later: **Settings → Plugins → your plugin → Delete app**.

</details>

<details>
<summary><b>⚫ Codex</b> (ChatGPT plan: CLI, IDE, app)</summary>

<br>

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.crew]
command = "node"
args = ["<plugin>/cli/crew-mcp.js", "--workspace", "<workspace>"]
```

Copy `<plugin>/rules/AGENTS.md` into `<workspace>/AGENTS.md` and add this line at its end: *"For any request about my job search, read and follow `<plugin>/skills/jobhunt/SKILL.md`."* Then run Codex from `<workspace>` and talk normally.

</details>

<details>
<summary><b>🌙 Kimi Code</b> (CLI)</summary>

<br>

From your job-hunt folder:

```bash
kimi --skills-dir <plugin>/skills
```

Then talk normally. Optionally copy `<plugin>/rules/AGENTS.md` to `<workspace>/AGENTS.md`.

> Kimi's web chat (kimi.com) can't run local tools. Use Kimi Code.

</details>

<details>
<summary><b>🔷 Gemini CLI</b></summary>

<br>

```bash
gemini extensions install <plugin>
```

`gemini-extension.json` registers the MCP server and loads `rules/AGENTS.md`. Set `CREW_WORKSPACE=<workspace>` or start Gemini from your job-hunt folder.

</details>

<details>
<summary><b>🛰️ Google Antigravity</b> (scheduled, autonomous crew)</summary>

<br>

1. Register the MCP server in Antigravity's MCP settings:

```json
{ "mcpServers": { "crew": { "command": "node", "args": ["<plugin>/cli/crew.js", "mcp", "--workspace", "<workspace>"] } } }
```

2. Install the scheduled agents:

```bash
node <plugin>/lib/setup-antigravity-tasks.js --install-sidecars --timezone Asia/Riyadh --hour 8
```

Each morning it checks what is waiting, does it, and writes you a short update.

</details>

### Which apps work

`<plugin>` and `<workspace>` mean the same as above. The app needs Node.js 18 or newer on your computer.

| App | Install | Plain talk from the first message | `crew_*` tools | Status |
|---|---|:---:|:---:|---|
| **Claude Cowork** | Marketplace or upload | ✅ | ✅ via skills | ✅ Tested |
| **Claude Code** | Marketplace | ✅ | ✅ via skills, optional MCP | ✅ Tested |
| **Claude Desktop chat** | Edit config file | — | ✅ MCP | ✅ Tested |
| **ChatGPT** | Custom MCP plugin + tunnel | — | ✅ MCP over HTTPS | ✅ Tested |
| **Codex** | `config.toml` | via `AGENTS.md` | ✅ MCP | ✅ Tested |
| **Kimi Code** | `--skills-dir` | ✅ | ✅ via skills | ✅ Tested |
| **Gemini CLI** | Extension | ✅ | ✅ MCP | Not re-tested |
| **Antigravity** | MCP + scheduled tasks | ✅ | ✅ MCP | Not re-tested |

> 💡 **Your job-hunt folder** is any folder you choose (for example `~/JobHunt`). It holds your profile and pipeline. Keep it separate from the plugin folder, which is replaced on every update.

> **Tools only** (Claude Desktop chat, ChatGPT) means the app can use the search and CV tools but does not read the guidance that makes plain talk work so well. Start with your CV and say clearly what you want.

---

## Your folder

Pick any folder for your job hunt, separate from the plugin's own folder.

| In it | What it is |
|---|---|
| `applications/<company>-<role>/` | Your CV and letter for each job, and notes such as the day you applied |
| `dossier.json` | What you told it: your history and what you are looking for |
| `.crew/` | Saved jobs and history. Leave this one alone |

To look at everything on one page, run `node <plugin>/cli/crew.js ui --workspace <workspace>`. It opens on your own computer only.

<p align="center">
  <img src="https://raw.githubusercontent.com/LiLara-AI/jobhunt-crew/main/docs/assets/dashboard-pipeline-board.png" alt="A local page listing saved jobs by stage, with invented companies" width="92%">
  <br><sub>The local page, with invented companies.</sub>
</p>

---

## When something goes wrong

| Problem | Fix |
|---|---|
| Cowork: **"Marketplace sync failed"** | Use version 0.2.3 or later. If it still fails, give the Claude GitHub App access to this repo (GitHub → Settings → Applications → Claude → Repository access), or use **Upload a plugin** instead. |
| Cowork: **"may not ship bin/ executables"** | You have a version older than 0.2.3. Update or re-upload. |
| Files land in the wrong folder | Pass `--workspace <folder>` or set `CREW_WORKSPACE`. Never use the plugin folder as your workspace. |
| ChatGPT can't connect | Check that the server and tunnel are both running, the URL ends with `/mcp/<token>`, and authentication is set to **No authentication**. |
| Kimi: unknown `--mcp-config-file` | Current Kimi Code uses `--skills-dir` instead (see the Kimi steps). |
| Job-board sweep finds nothing | The sandbox may block internet access (Cowork can). `crew discover smoke` reports this clearly. |
| Anything else | Run `node <plugin>/cli/crew.js doctor --workspace <workspace>` and share the output. |

---

## How it is built

```mermaid
flowchart LR
    U(["You, in plain words"]) --> J["jobhunt<br/>works out what you want"]
    J --> F["find-jobs"] --> G["judge-job"] --> C["honest-cv"] --> S(["You review and press Submit"])
    J --> O["interview-prep · offer-review<br/>contacto · career-advisor · update"]
```

- **Skills** hold the guidance and **the AI app** does the reading, judging and writing. **The engine** (plain Node.js, no packages) searches public job feeds, keeps the list, makes the files and checks for facts you never gave.
- `jobhunt` is the front door. The others: `setup`, `find-jobs`, `judge-job`, `honest-cv`, `resume-enhancer`, `humanize-cv`, `apply-multi-vacancy`, `contacto`, `interview-prep`, `offer-review`, `career-advisor`, `update`.
- Every change to a saved job is added to `.crew/ledger.jsonl` as a new line, so its history stays. A job closes only on evidence, and only a person can mark an application as sent.
- The rules every app follows are in [`rules/AGENTS.md`](rules/AGENTS.md).

<details>
<summary><b>Commands, for people who like a terminal</b></summary>

<br>

```bash
node <plugin>/cli/crew.js demo                                 # try it offline with invented data
node <plugin>/cli/crew.js doctor --workspace <workspace>       # check the folder is healthy
node <plugin>/cli/crew.js ui --workspace <workspace>           # open the local page
node <plugin>/cli/crew.js backup --workspace <workspace>       # save a copy of your job list
node <plugin>/cli/crew.js discover sweep --workspace <workspace>   # search the public job feeds
node <plugin>/cli/crew.js tool list --workspace <workspace>    # every tool and its arguments
node <plugin>/cli/crew.js help                                 # everything else
```

</details>

<details>
<summary><b>Agents, for scheduled runs</b></summary>

<br>

| Agent | Does |
|---|---|
| Dispatcher | The morning round and the short update |
| Recon | Finds and judges jobs |
| Scribe | Writes CVs and letters |
| Inquisitor | Catches slips in a draft, such as a mistyped figure |
| Critic | A second opinion on a draft, as advice |
| Liaison | Replies, follow-ups, scam warnings |
| Navigator | Job sites that need you to sign in, stopping before Submit |

There is also a [Gemini desktop edition](gemini-desktop-pack/) that leaves its suggestions for the main program to pick up.

</details>

---

## Development

```bash
git clone https://github.com/LiLara-AI/jobhunt-crew.git && cd jobhunt-crew
npm test                     # end-to-end suite
npm run test:unit            # unit tests (includes committed bundle parity)
npm run test:all             # lint + clean-room + zero-PII + forbidden + package + unit + e2e
```

The marketplace installs from `plugins/jobhunt-crew/`, a committed build of this repo for Claude. After changing skills, agents, or engine code, rebuild and commit it (a test fails if it drifts):

```bash
node scripts/build-claude-plugin.js --out plugins/jobhunt-crew   # marketplace bundle
node scripts/build-claude-plugin.js --zip                        # dist/jobhunt-crew-plugin.zip for upload
claude plugin validate plugins/jobhunt-crew
```

In the Claude bundle the entry scripts ship as `cli/` instead of `bin/`, because claude.ai rejects plugins with a top-level `bin/` folder.

---

## License

MIT © 2026 JobHunt Crew Authors. See [LICENSE](LICENSE) and, for attributions and clean-room provenance, [NOTICE](NOTICE).
