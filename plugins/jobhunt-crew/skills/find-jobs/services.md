# Keys, connectors and scraping tools the user already has

LinkedIn, Indeed, Bayt and a few others refuse a program. Some users already have a way in: a key for a
job data service, a job search connector in this app, or a scraping tool. Look once, use all of it, save
everything. Nothing has to be installed, and nobody needs a key to get a good search.

## 1. Look

- **Keys.** `crew discover services --json` [action: services] lists the services the engine can read, with `ready: true` where a key is in the environment. Never ask for a key in the chat, never print one,
  never write one to a file.
- **Connectors.** Look through your own tools for job search: Indeed, JobDataLake, Dice, Himalayas or
  another.
- **Scraping tools.** A plugin, a local tool such as JobSpy, an Apify connector, or a file the user
  exported. Results they already have are as good as new ones: ask for the file if they mention one.

## 2. Use

**Keys.** `crew discover search-services --json` [action: search_services] searches every ready service with all
titles and cities, and saves what it finds.
Each service has a limit per run, so a free allowance is not gone after one search. Every report has:

| In the report | Meaning | What to do |
|---|---|---|
| `found` | jobs brought home | they are saved |
| `left` | searches not done yet | to go on, run again with `--more` [`more: true`]; it repeats nothing |
| `allowance reached` | nothing more until it renews | say so in one line, go on with the other roads |
| `key refused` | the key is wrong or expired | tell the user which service, never the key |
| `failed` | single searches without an answer, and why | mention it if much was lost |

Use `--more` when the first run brought fitting jobs. Running without it pays for the same answers twice.

**Connectors.** `crew discover connector-searches --json` [action: connector_searches] gives the searches ready to use: title, place and country, the
user's own titles first. Put them into the fields your tool has. Ask for the next page while fitting jobs
keep coming.

**Scraping tools.** Take the results as they are. Do not start a scraper against a site that refuses
programs (LinkedIn, Indeed, Bayt, GulfTalent, Naukrigulf): open those in the user's own browser instead.

## 3. Save

`crew discover read-results --file jobs.csv --tool JobSpy --save --json` [action: read_results, `results` or `file`, `tool`,
`save: true`] takes a file or an answer exactly as it came: JSON,
JSON lines, CSV, a Markdown table or text with labels, in any language. Do not retype or shorten it first.

- Look at `columns` in the answer. If a column was taken for the wrong thing, name it with the tool:
  `columns: { title: "Kennung", link: "Adresse" }`, on the command line `--columns "title=Kennung;link=Adresse"`.
- `unused` lists every entry that could not be read, with the reason. Mention it when it is more than a few.
- Save everything, also what you doubt: the same checks for title and place run there.
- A row marked `partial` has only part of the advert. Open the employer's page before you recommend it.
- `sourceDetails` says where an advert stood, for example "LinkedIn, through Google Jobs (SerpApi)".

## 4. Recommend at most one, and only when it helps

Say nothing about services when the search went well. When the closed boards matter in this country and the
user wants more than their own browser and alert emails bring, name one service, once, with its real
allowance. They open the account themselves and put the key into the environment.

| For | Recommend | Free (checked 2 January 2027) |
|---|---|---|
| The Gulf, Egypt and most countries | JSearch: Google Jobs, which carries LinkedIn, Indeed, Bayt and others | 200 requests a month, 10 jobs each, no card |
| Mainly Bayt | SearchApi: searches Bayt itself, in English and Arabic | 100 searches; whether they renew is not stated |
| Western Europe, North America, India, Australia | Adzuna: a personal job search is expressly allowed | yes, limits stand in the account |

If they already have SerpApi (250 searches a month), they need no JSearch: both read Google Jobs. Google
shows a part of what each board has, so never call LinkedIn or Bayt searched because of it.

Do not recommend TheirStack's free plan: its terms allow it only for trying the service out. The full list
with prices, countries and the services left out with the reason is in the answer of `services`. Prices and allowances
change: look at the service's own page before you name a number older than a few months.
