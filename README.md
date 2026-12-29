# FlightDeck API (flight_deck_backend)

The server behind [FlightDeck](https://github.com/mdfakihTL/flight_deck), the agentic SDLC demo app.
Live: API https://flightdeck-api-u7bf.onrender.com (Render) · app https://flightdeck-red-theta.vercel.app (Vercel)
· database on Neon (project `flight-deck`, branch `production`).
It does three jobs:

1. **Sign-in.** There is one account for each FlightDeck seat (the 11 people on the sign-in page) and one
   **super admin** account. A seat account always sits in its own seat. The super admin can sit in any
   seat, opens every screen, and is the only account that can open the **Opportunity Radar**.
2. **The live Opportunity Radar** (super admin only). Idea cards, outside signals, every agent run
   and each card's history are kept in Postgres. When a person presses a job on a card, the server
   builds the job from the database and sends it to one of the four Radar agents in TLE's Open WebUI.
   For Fit & Size and Proposal it first asks the team's **project memory** (an MCP code graph of
   `alumni` and `trainers_portal_android`) what TLE's platform already has, using the Radar's own
   key. These keys stay on the server and never reach the browser.
3. **The floor.** The fifteen steps and seven gates FlightDeck's screens show, run by real agents: Intake,
   Requirements, UX/UI, Specs & Architect, AWS DevOps, Coding, Testing and the Context Agent, with their subagents, all in
   TLE's Open WebUI. People decide at every gate, in the app or in **Jira**. Requests, approvals, the crew's
   numbers, AI budgets and the black box come from here. With the super admin's switch "Demo data" on, the same
   screens run on made-up data in the browser instead.

Stack: Node 22, TypeScript, Fastify 5, node-postgres, zod. Hosted on Render, with the data in Neon
Postgres. The FlightDeck app itself is a static site on Vercel.

---

## API

Every answer has the same shape: `{ "success": true, "data": … }` or
`{ "success": false, "error": { "code": "…", "message": "…" } }`.
To make a signed-in call, send `Authorization: Bearer <token>` with the token from login.

| Method and path | Who | What it does |
|---|---|---|
| `GET /healthz` | anyone | Checks the server and the database (Render's health check). On Render it also names the commit that runs. |
| `POST /api/auth/login` | anyone | Takes `{ username, password }` and returns `{ token, expiresAt, user, settings }`. |
| `GET /api/auth/me` | signed in | Returns the account behind the token, and the app-wide `settings` (`{ demoData }`). |
| `POST /api/auth/logout` | signed in | Ends this session. |
| `POST /api/auth/password` | signed in | Takes `{ currentPassword, newPassword }`. Changes your own password, keeps this session and signs out the others. A wrong current password gets a 403 (the app stays signed in); after 5 wrong tries the form waits 15 minutes. |
| `GET /api/radar/agents` | super admin | Lists which Radar agents Open WebUI has (`ready`, `missing`). |
| `POST /api/radar/agents/ask` | super admin | Takes `{ agent, prompt }` and returns `{ text }`. Only the four Radar agent ids are accepted. |
| `POST /api/radar/memory/ask` | super admin | Takes `{ agent, ideas[1–3], task? }`. It asks every project and returns the combined answer with `verdict`, `confidence` and `failed`. |
| `GET /api/radar/memory/status` | super admin | Says how fresh each project's memory is (`graph_freshness`, no AI). |
| `GET /api/radar/board` | super admin | The live Radar in one call: `{ ideas, signals, runs }` (the 60 newest runs, without their prompts). |
| `GET /api/radar/ideas/:id/history` | super admin | One card's case file: `{ idea, events, runs }`, runs with the exact job each agent got. |
| `POST /api/radar/ideas` | super admin | Adds a spotted card: `{ title, plain?, kind, scout, signals?, watches?, otherSources?, needsOutsideDecision?, needsFinanceLine?, windowCloses? (YYYY-MM-DD) }`. |
| `POST /api/radar/ideas/:id/score` | super admin | A person sets the score inputs `{ extraEnrolmentsPerMonth, hoursSavedPerMonth, confidence, risk, buildPeopleDays, runCostPerYear, weeksToProof, version }`. Clears the sample flag; a spotted card becomes scored. |
| `POST /api/radar/ideas/:id/move` | super admin | `{ to, version }` along the loop: scored → board pick → building → 30-day test → scaled, or stopped. Never to the board while an outside decision waits. |
| `POST /api/radar/ideas/:id/park` | super admin | `{ parked, version }`, scored cards only. |
| `POST /api/radar/ideas/:id/run` | super admin | `{ job }`: `memory` (project memory only), `size` (Fit & Size), `propose` (Proposal) or `lesson` (Win/Loss), each only at the stages it fits. Returns the saved `run`, which may have `status: "error"` and the reason. One run per card at a time. |
| `POST /api/radar/ideas/:id/delete` | super admin | `{ version }`. Deletes the card with its runs and history; signals that fed it stay, unlinked. The audit log keeps what it was. |
| `GET /api/radar/automations` | super admin | The two card-building automations (`outside_cards`, `inside_cards`): on or off, tested, runs today, last run, and whether the daily schedule is set up. |
| `POST /api/radar/automations/:id/test` | super admin | Runs it as a test: the agent says what it would make; nothing is made. A test that finds nothing new still counts. One test (or one successful run) is needed before it can be switched on. |
| `POST /api/radar/automations/:id/run` | super admin | Runs it for real (no test needed first): makes the cards (or, for news, the signals), marked as made by the agent. At most 3 real runs a day per automation. |
| `POST /api/radar/automations/:id/switch` | super admin | `{ on }`. Only a switched-on automation runs on the daily schedule. |
| `POST /api/radar/automations/tick` | scheduler key | `Authorization: Bearer <RADAR_CRON_TOKEN>`. The night's wake-up call, from `.github/workflows/radar-daily.yml`. Answers 202 with `{ started, enabled, nextRunAt }`. It starts the day's runs only between 7:00 and 7:05 AM IST, if the server's own timer has not; at any other time it runs nothing. |
| `GET /api/radar/context` | super admin | Business context: every source (notes and files, without their text), counts per topic, upload limits. |
| `POST /api/radar/context/notes` | super admin | `{ title, topic, text, pinned }`. Up to 300,000 characters of text. |
| `POST /api/radar/context/files` | super admin | A form upload: `topic`, `pinned` and up to 8 `files` (10 MB each, 30 MB in all). PDF, Word, PowerPoint, Excel, CSV, text, Markdown, JSON, HTML. Returns `{ added, failed }`, each failure with a plain reason. |
| `GET /api/radar/context/:id` | super admin | One source and the text agents read from it. |
| `POST /api/radar/context/:id/update` / `delete` | super admin | `{ title?, topic?, pinned?, version }` / `{ version }`. |
| `GET /api/radar/context/preview?q=` | super admin | The business context an agent would get for a card about `q`. |
| `POST /api/radar/signals` | super admin | Adds a public news item `{ watch (M1–M9), tone, headline, means, sourceName, sourceUrl (https), publishedOn, ideaId? }`. The link is stored and shown, never fetched by the server. |
| `POST /api/radar/scan` | super admin | The Market Scout reads the 8 newest open signals and the open cards. Returns the saved `run`. |
| `GET /api/floor` | every seat | Everything the screens show at once: the requests this person may see, the crew with its numbers, budgets, activity, the black box (seats that may read it), and what is connected. |
| `GET /api/floor/requests/:id` | asker, or sees all | One request with its whole case file. `live` says what this person may do beyond the open gate. |
| `POST /api/floor/requests` | can raise | `{ text, channel?, priority?, projects?, dept?, key? }`. Intake starts at once. The same `key` raises one request. |
| `POST /api/floor/requests/:id/pick` | asker | `{ ids[], together? }`. H0: the needs to take up; each further one gets a request of its own, or with `together` all of them stay in this one. An empty list takes up nothing. |
| `POST /api/floor/requests/:id/gate` | whoever signs that gate | `{ choice, note?, gate, since }`. H1, H2, H4, H5, H6. `since` is `stepStartedAt` as the person saw it: `409 stale` when the gate opened again. `403 own_work` for one's own work. |
| `POST /api/floor/requests/:id/build` `confirm` `build-myself` `pushed` | developer, tech lead | `/agent build`, `/confirm`, or building it by hand. |
| `POST /api/floor/requests/:id/answer` | the role that was asked | `{ text, askedAt }`. |
| `POST /api/floor/requests/:id/test` | developer, tech lead, QA | `{ scope: smoke \| load \| all }`, against the test site in `CHECK_TARGETS`. |
| `POST /api/floor/requests/:id/back` | whoever may take that decision | `{ stage, note? }`. Takes a decision back, until the change is merged. |
| `POST /api/floor/requests/:id/hold` `agents` `stop` `reopen` `comment` | by rule | Pause or resume (also after three failed tries), agents off for this item, stop, open again, comment. |
| `GET /api/floor/requests/:id/documents/:doc` | by rule and wall | One document. Add `/file?format=docx`, `md` or `html` to download it. |
| `POST /api/floor/settings` | by rule | Pause an agent, set ceilings and budgets, ask for or answer a top-up. |
| `GET /api/delivery/jira` | super admin | Whether Jira is connected, the last sync, and which Jira account is which seat. |
| `POST /api/delivery/jira/people` | super admin | `{ accountId, userId \| null }`: links a Jira account to a seat, or unlinks it. |
| `POST /api/delivery/jira/sync` | super admin | One full pass now. |
| `POST /api/jira/webhook` | webhook secret | `X-FlightDeck-Secret: <JIRA_WEBHOOK_SECRET>`. Only says "look now": the body is never read. |
| `POST /api/admin/demo-data` | super admin | `{ on }`. Shows or hides FlightDeck's made-up demo data on every seat. Off by default; each change goes to the audit log. |
| `GET /api/admin/users` | super admin | Lists every account. Hashes are never included. |
| `GET /api/admin/audit?limit=50` | super admin | Shows recent sign-ins, password changes and Radar calls. |
| `GET /api/admin/whoami` | super admin | Shows the address the API sees for you and the proxy headers, to check the visitor address comes through. |

### How the Radar uses the project memory guide

- Each call passes the two fields the guide asks for: `question` and `task`. The task is a story key,
  `RADAR-<card id>`, for example `RADAR-employer-desk`, so every answer can be traced in project
  memory's log under `radar-agent`.
- The question is always the agent's fixed question (from `src/radar/radarAgents.json`) followed by up
  to three idea cards. Email addresses and phone numbers are removed first. The browser can never send
  a question of its own.
- Every project in `PROJECT_MEMORY_PROJECTS` is asked at the same time. Answers marked
  `confidence: unconfirmed` reach the agent labelled "a lead to check, not a fact". The agent is also
  warned when a graph is behind the code (`graph_current: false`) or names routes that do not exist
  (`unverified_routes`).
- `trainers_portal_android` holds the Android app only, so answers about its server side will be
  incomplete. That is a limit of project memory today.

### The live Radar's data

Four tables, added by `migrations/002_radar.sql`:

- `radar_ideas`: the cards, with their score inputs and a `version` that goes up on every change. A
  change sent with an old version gets `409 stale`, so a stale page never overwrites a newer one. The
  score itself is never stored: the app works it out from the inputs and the Finance rate card.
- `radar_signals`: public news the Market Scout reads, each with its https link.
- `radar_runs`: every job an agent got and every project memory lookup, with the reply or the reason
  it failed, what project memory said (`memory`: verdict, confidence, graph commit, projects that did
  not answer), the story key (`task`) and the exact job (`prompt`). Prompts hold only card and public
  signal text.
- `radar_idea_events`: each card's history (created, scored with the old and new numbers, moved,
  parked). The Win/Loss agent writes its lesson from it.

The live Radar starts empty. `migrations/003_radar_starter.sql` once loaded 20 starter cards with
made-up sample scores and 12 outside signals; `004_radar_clear_starter.sql` removes exactly those rows
(only if no person created them, and only cards still marked `sample`), so only real cards and signals
remain. The sample data lives on in the app's "Understand this module" walkthrough, and the tests load
003's SQL as their fixture.

**Finding signals in the news** (`news_signals`; `src/radar/newsFeeds.ts`, `newsScout.ts`, `newsRunner.ts`,
migration `007_radar_news.sql`). Flight Control reads Google News RSS (Bing News RSS if Google does not answer)
for one fixed query per outside watch (M1–M9), keeps stories from the last 21 days, drops ones already saved or
already weighed (`radar_news_seen`), and shows up to 30 to a sixth agent, the **News Scout**
(`flightdeck-news-scout`, JSON only). It picks at most 5 that matter for TLE, one per event, with the watch,
opportunity/threat/worth knowing, and what it means. Headline, link, source and date always come from the feed.
Picks are saved as outside signals with `origin = 'agent'`. Only those fixed feed addresses are ever fetched;
items' own links are stored, never fetched. On the daily schedule it runs first, so `outside_cards` has fresh
signals to turn into cards.

**Card-building automations** (`src/radar/automationRunner.ts`, migration `005_radar_automations.sql`).
A fifth agent, **Card Builder** (`flightdeck-card-builder`, Gemini 3.8 Flash), answers in JSON only:

- `outside_cards`: reads up to 8 outside signals that no card uses yet, and the cards already on the Radar.
  Each card it makes must name the signals it comes from; those signals then point at the card.
- `inside_cards`: Flight Control first asks every project in project memory a fixed question (half-built
  features, things users cannot do, slow manual steps, unused data; task `RADAR-inside-scan`), then the Card
  Builder turns the answer into leak or gap cards for TLE's own apps.

Each outside signal is read once (`radar_signals.built_from_at`), and a deleted card's title goes to
`radar_rejected_cards`: the Card Builder is told about those and they are never made again.
Every card is cleaned, compared with what is already on the Radar (titles are compared loosely), capped at
3 a run, and made as **spotted** with `origin = 'agent'` and the run that built it. A person still scores,
picks or deletes it. Rules: a test first, then switch on; 3 real runs and 10 tests a day each; one run per
automation at a time; a scheduled run only for a switched-on automation that has not run today.

**The daily schedule.** Switched-on automations run by themselves at 7:00 AM IST, once a day, and at no other
time. The server's own timer starts them (`src/radar/dailyScheduler.ts`); the day is claimed in
`radar_automations.schedule_day`, so two timers or calls never run it twice. The automations go one after
another (news first, since cards are built from it), so later ones start when the one before is done. If the
server is down from 7:00 to 7:05, that day is skipped, never run late; if it stops halfway (a deploy, a
restart), the rest of that day is skipped too. `audit_log` shows what was due (`radar.schedule_started`) and
how each run ended (`radar.automation_run`). GitHub's scheduler has started 5 to 6 hours late, so it does
not start the runs: it calls the tick route four times a night to wake Render's free server. From 11:00 PM
IST, while an automation is on, the server then visits its own address (`RENDER_EXTERNAL_URL`, set by Render)
every 10 minutes to stay awake until 7:00. That uses up to 8 of the workspace's free hours a night (750 a
month, shared by its free services); on a paid plan, which never sleeps, the wake-up calls are not needed.
GitHub switches a public repository's schedules off after 60 days without activity: re-enable it under
Actions. Only the live server (`NODE_ENV=production`) runs the timer. To turn it on: make a key (`openssl rand -hex 32`), set it as
`RADAR_CRON_TOKEN` in Render's dashboard and as a repository secret with the same name on GitHub. Run the
workflow once by hand (Actions → Radar daily automations → Run workflow) to check it.

**Business context** (the agents' ontology; migration `006_radar_context.sql`, `src/radar/context*.ts`,
`src/radar/fileText.ts`). Subject experts write notes or upload files under nine topics (what TLE is,
programmes, learners/employers/partners, how work runs, goals, numbers, rules, words, other). Only the text is
kept: files are read on the server (PDF with `unpdf`, Office files unzipped with `fflate`, size-checked first
against zip bombs; old `.doc/.ppt/.xls` and images are refused with a reason), emails, phone numbers, Aadhaar
and PAN are removed, and the text is cut into ~1,200-character chunks indexed with Postgres full-text search.
Every agent job (card jobs, the Market Scout scan, both card-building automations) gets a `<context>` block
of up to 3,500 characters: the opening of up to three **pinned** sources, then the chunks that best match the
job's words. The run keeps which sources it used (`radar_runs.context`). The agents' shared rules treat
`<context>` as data, like `<inputs>` and `<memory>`.

How one run goes (`src/radar/runRoutes.ts`): the page names a card and a job → the server reads the
card and checks the job fits its stage → for Fit & Size, Proposal and "check project memory", it asks
every project in `PROJECT_MEMORY_PROJECTS` at once, with the story key `RADAR-<card id>` → it builds
the job (`src/radar/jobs.ts`), fencing the card and the memory answer as data → it hands the job to
the agent → it saves the whole run and writes `radar.run` to the audit log. If project memory does not
answer, the agent still works from the card alone, and the run says so.

### The floor (`src/delivery/`)

Eight agents, twelve subagents and one orchestrator take a request from a first message to live. The steps, who signs
each gate and what comes out are in [how it is built](docs/architecture.md); the rest is in
[the agents and the orchestrator](docs/agents.md) · [context and memory](docs/context-and-memory.md) ·
[testing](docs/testing.md) · [Jira](docs/jira.md) · [mockups in the real look](docs/looks.md) ·
[where code lives](docs/code-homes.md) · [running it](docs/runbook.md).

- **One engine, two doors.** `engine.ts` and `actions.ts` hold every change. The API and the Jira link both call them, so a
  click here and a move in Jira meet the same rules (`deliveryRules.ts`).
- **The case file is the source of truth.** Each change and its message in `delivery_events` are one transaction.
- **The model proposes, code decides.** Answers are JSON checked by zod and by each job's own checks. A refused answer
  goes back with the reason, 3 tries in all. Without project memory nothing is ever called "already there".
- **A decision can be taken back** until the change is merged. What came after it is set aside, not erased.
- **What no agent can do here** is said, not acted out: nobody has AWS access, no code is run, and no test site is called
  unless one is set up. A person says when a release is live.
- **Standards.** Only 38 of TLE's 62 mandatory standards are checked: the wording of the other 24 is not in
  FlightDeck yet, and every tech spec says so. Add them to `architectureKnowledge.json`.
- **Jobs survive restarts.** A job claims its request with a token; an answer that comes back after the
  request moved on is kept but not used. A stopped server gives its jobs back. At most 3 jobs run at once.
- **Daily limits**: 10 new requests a person and 60 in all; 120 agent jobs a request, 300 a person's requests and 600 in all
  (`deliveryRules.ts`), besides the ceilings and budgets people set.
- **Who sees what.** What Intake and Requirements write goes straight to the person who asked, so they get other people's
  requests in full only when that person may see them all. Walls keep hidden tests, prompts and code from seats that may not
  see them.
- **Pages from an agent are not trusted.** A mockup keeps only plain page elements and styles (`mockupHtml.ts`) before it is
  shown or attached in Jira.
- Personal details (emails, phone numbers, Aadhaar, PAN) are removed before anything is saved or sent.

### Sign-in safety

- Passwords are stored as scrypt hashes only. Tokens are 256-bit random values, and the database keeps
  only their SHA-256. A session lasts 12 hours (`SESSION_TTL_HOURS`).
- After 5 wrong passwords for one username, that address waits 15 minutes before it can try again. A
  single address therefore cannot lock an account for everyone. After 10 wrong passwords within an
  hour from anywhere, the account itself locks for 15 minutes. Login is also capped at 10 tries a
  minute per address, and only two password checks run at a time.
- Everyone can change their own password from the app (seat menu → Change password). A new password
  needs 12+ characters, must not contain the username, and must not be a common one like `Admin@1234`.
  The rules are in `src/auth/passwordRules.ts`; the app keeps a copy to explain them before sending.
- Every sign-in, failed sign-in, password change and Radar call or change is written to `audit_log`. The
  log never stores passwords, tokens or prompts (a Radar run's job is kept with the run in `radar_runs`).

---

## Run it on a laptop

```bash
npm install
cp .env.example .env            # fill in the agents, project memory and Jira (see "Settings" below)
npm run credentials:generate    # makes credentials.local.json (git-ignored): one password per account
npm run local                   # API on http://localhost:8080 with a database of its own, kept in .pglite/
```

`npm run local` never touches the database in `DATABASE_URL`. The agents, project memory and Jira are the real ones.
**`npm run dev` does use `DATABASE_URL`, and runs new migrations on it: never start it with the live address there.**

Then run the FlightDeck app with `npm run dev`. Its Vite server forwards `/api` to `localhost:8080`.

Tests: `npm test` (real Postgres via PGlite, including the `pg` driver over the wire), or
`npm run coverage`.

---

## Deploy: Neon (database) + Render (API) + Vercel (app)

### 1. Neon

1. Create a project in **AWS Asia Pacific (Singapore)**, next to Render's Singapore region. Or link an
   existing one: `neon login`, then `neon init -y --agent claude-code --org-id <org> --project-id <project>`
   in this folder. That writes `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` into `.env` and
   creates `neon.ts` (Neon's config: new branches expire after 7 days).
2. Either the pooled or the direct string works: migrations use transaction-scoped locks, which are
   safe behind Neon's pooler. If you change `sslmode=require` to `sslmode=verify-full`, the `pg`
   driver stops printing its SSL warning.

### 2. Create the accounts (once, from your laptop)

```bash
# in .env: DATABASE_URL=<the Neon connection string>
npm run db:setup                # uses the same credentials.local.json
```

`db:setup` prints usernames only. Existing accounts keep their passwords. To replace them all, run
`npm run credentials:generate -- --force`, then `npm run db:seed -- --reset-passwords`. A reset also
signs those accounts out.

### 3. Render

1. **New → Blueprint**, then pick this repo. `render.yaml` sets up the `flightdeck-api` web service
   (free plan, Singapore, health check `/healthz`).
2. When Render asks for the secret values, enter:
   - `DATABASE_URL`: the Neon string
   - `CORS_ORIGINS`: the FlightDeck app's address, for example `https://flightdeck-red-theta.vercel.app`
   - `OPENWEBUI_BASE_URL` and `OPENWEBUI_API_KEY`
   - `PROJECT_MEMORY_KEY`: the Radar's own key (`pm_radar_…`)
   - `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_WEBHOOK_SECRET` (see [docs/jira.md](docs/jira.md))
3. Deploy. Migrations run on every start. Check `https://<service>.onrender.com/healthz`:
   `version` has to be the commit you deployed.
4. In Vercel, set `VITE_API_BASE_URL=https://<service>.onrender.com` on the FlightDeck project (type
   Config: it is a public address, not a secret) and redeploy, since the value is written into the page
   at build time. Then put the Vercel address in the API's `CORS_ORIGINS`.

The free plan sleeps after 15 minutes without traffic, so the first request after that takes up to
about a minute. The app tells people it is waking the server.

**Visitor address.** On Render a request passes through Cloudflare and then a varying number of Render
proxies, so counting hops in `X-Forwarded-For` is unreliable (it gave `10.x` Render addresses, then
changing Cloudflare `162.158.x` / `172.6x.x` addresses). Cloudflare always writes the real visitor into
`CF-Connecting-IP` and overwrites any value a caller sends, so `render.yaml` sets
`CLIENT_IP_HEADER=cf-connecting-ip`. Sign-in limits, rate limits and the audit log then use the real
address. `TRUST_PROXY_HOPS` is only the fallback when the header is missing. Check with
`GET /api/admin/whoami`. Never set `CLIENT_IP_HEADER` where no trusted proxy overwrites that header.

---

## Settings

| Variable | Needed | Default | What it is |
|---|---|---|---|
| `DATABASE_URL` | yes | | The Neon connection string. |
| `CORS_ORIGINS` | in production | none | The FlightDeck app's address or addresses, comma-separated, origin only. |
| `PORT` | | 8080 (Render sets it) | |
| `SESSION_TTL_HOURS` | | 12 | |
| `CLIENT_IP_HEADER` | | none (Render: `cf-connecting-ip`) | A header a trusted proxy always sets to the visitor's address. |
| `TRUST_PROXY_HOPS` | | 1 (Render: 3) | Fallback: proxies in front of the API whose address entries are trusted. |
| `LOGIN_MAX_FAILURES` / `LOGIN_FAILURE_WINDOW_MINUTES` | | 10 / 60 | When an account locks. |
| `LOGIN_IP_MAX_FAILURES` / `LOGIN_LOCK_MINUTES` | | 5 / 15 | How many tries per address and username, and how long a lock lasts. |
| `LOGIN_RATE_PER_MINUTE` | | 10 | Login tries per address per minute. |
| `OPENWEBUI_BASE_URL`, `OPENWEBUI_API_KEY` | for every agent | | TLE's Open WebUI (https only). |
| `PROJECT_MEMORY_URL` | for the Radar | | `https://project-memory-ten.vercel.app/mcp`. A pasted `?project=` is read too. |
| `PROJECT_MEMORY_KEY` | for the Radar | | The Radar's key (role `radar-agent`). |
| `PROJECT_MEMORY_PROJECTS` | | `alumni` | For example `alumni,trainers_portal_android`. |
| `PROJECT_MEMORY_DELIVERY_KEY` | | the Radar's key | The delivery agents' own project memory key, so its logs tell them apart from the Radar. |
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | for Jira | | For example `https://your-team.atlassian.net`. Until all three are set, requests run in FlightDeck alone. |
| `JIRA_PROJECT_KEY` | | `FDT` | The one project FlightDeck shares. |
| `JIRA_WEBHOOK_SECRET` | | | 32+ characters. Jira's automation rule sends it. |
| `JIRA_SYNC_SECONDS` | | 60 in production, else 0 | How often FlightDeck looks at Jira by itself. 0: only when told. |
| `APP_URL` | | first https address in `CORS_ORIGINS` | The app's address, for links in Jira. |
| `GITHUB_TOKEN` | for new projects on GitHub, and to read a repository | on a laptop: the login of the GitHub CLI | Its rights are in [docs/code-homes.md](docs/code-homes.md). |
| `GITHUB_OWNER` | | the token's own account | The GitHub organisation new repositories belong to. |
| `GITHUB_REPO` | for the Coding agent to read an existing project | | `owner/name`. Unset: work on existing projects is written from the documents alone. |
| `GITHUB_BASE_BRANCH` | | `main` | The branch it reads and opens draft pull requests against. |
| `CODECOMMIT_REGION` | for new projects on in-house AWS | | `ap-south-1` or `ap-south-2`. The login is AWS's usual one ([docs/code-homes.md](docs/code-homes.md)). |
| `CHECK_TARGETS` | for smoke and load tests of requests | none | Test sites, comma-separated, for example `https://uat.example.com`. Never the live site. |
| `APP_LOOKS_DIR` | for mockups in the look of the real application | `looks.local` | The folder `npm run looks:sync` writes to. Never commit what is in it ([docs/looks.md](docs/looks.md)). |
| `RATE_LIMIT_PER_MINUTE` | | 300 | Requests a minute from one address. |
| `RADAR_CRON_TOKEN` | for the daily schedule | | 32+ characters. The same value as the GitHub repository secret `RADAR_CRON_TOKEN`. |

## Other commands

| Command | What it does |
|---|---|
| `npm run agents:sync` / `agents:check` | Creates or updates FlightDeck's agents in Open WebUI and checks that each one answers: the Radar's (`src/radar/radarAgents.json`; the app keeps a copy for its labels, so change both), the later phases' (`src/delivery/plannedAgents.json`) and the pipeline's (`src/delivery/deliveryAgents.json`). Add `-- --only delivery` for one group. |
| `npm run jira:setup` | Checks the Jira token, makes the project if it is not there, and checks its item types. |
| `npm run looks:sync -- <app> <folder>` | Takes how an application looks from a checkout of its frontend, for mockups ([docs/looks.md](docs/looks.md)). |
| `npm run looks:push -- <app>` | Saves that look in the database of `DATABASE_URL`, where the live server reads it. Changes one row, never the tables. |
| `npm run project:move -- <project> <REQ-…>` | Puts requests that got a repository of their own into the project they belong to ([docs/code-homes.md](docs/code-homes.md)). They start again at the branch step. |
| `npm run smoke` / `npm run load` | Is FlightDeck up and closed to strangers; how fast it answers ten people ([docs/testing.md](docs/testing.md)). |
| `npm run user:password -- <username>` | Gives one account a new random password, signs it out everywhere, and updates `credentials.local.json`. Use it when someone forgets a password they changed themselves; the file does not know passwords people picked in the app. |
| `npm run db:migrate` | Applies new SQL files in `migrations/`. The server also does this when it starts. |

## Keeping secrets safe

- `.env` and `credentials.local.json` are git-ignored. Never commit them, paste them into chat or
  tickets, or send them to an AI.
- Give each person only their own line from `credentials.local.json`. The super admin password is for
  the owner only.
- If a key leaks, rotate it. Open WebUI: create a new API key. Project memory: ask the team for a new
  Radar key. Then update the value in Render's dashboard.
