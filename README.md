# FlightDeck API (flight_deck_backend)

The server behind [FlightDeck](https://github.com/mdfakihTL/flight_deck), the agentic SDLC demo app.
Live: API https://flightdeck-api-u7bf.onrender.com (Render) · app https://flightdeck-red-theta.vercel.app (Vercel)
· database on Neon (project `flight-deck`, branch `production`).
It does two jobs:

1. **Sign-in.** There is one account for each FlightDeck seat (the 11 people on the sign-in page) and one
   **super admin** account. A seat account always sits in its own seat. The super admin can sit in any
   seat, opens every screen, and is the only account that can open the **Opportunity Radar**.
2. **The live Opportunity Radar** (super admin only). Idea cards, outside signals, every agent run
   and each card's history are kept in Postgres. When a person presses a job on a card, the server
   builds the job from the database and sends it to one of the four Radar agents in TLE's Open WebUI.
   For Fit & Size and Proposal it first asks the team's **project memory** (an MCP code graph of
   `alumni` and `trainers_portal_android`) what TLE's platform already has, using the Radar's own
   key. These keys stay on the server and never reach the browser.

The rest of FlightDeck's demo floor (requests, agents, budgets and so on) still runs in the browser on
made-up data.

Stack: Node 22, TypeScript, Fastify 5, node-postgres, zod. Hosted on Render, with the data in Neon
Postgres. The FlightDeck app itself is a static site on Vercel.

---

## API

Every answer has the same shape: `{ "success": true, "data": … }` or
`{ "success": false, "error": { "code": "…", "message": "…" } }`.
To make a signed-in call, send `Authorization: Bearer <token>` with the token from login.

| Method and path | Who | What it does |
|---|---|---|
| `GET /healthz` | anyone | Checks the server and the database (Render's health check). |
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
| `GET /api/architecture/runs` | developer, tech lead, Head of Tech, pipeline owner, super admin | Every design run, newest first: `{ configured, runs, startsLeftToday, canDecide }`. |
| `GET /api/architecture/runs/:id` | same | One run: `{ run, session, can }`. `session` is the agent's run, checked and trimmed: its messages, the open question round, the document and the tech lead's decision. `can` says what this person may do now (`answer`, `revise`, `retry`, `decide`, with `decideWhy` when not). |
| `POST /api/architecture/runs` | same | `{ title, requestRef? (eg TDRF-1065), build, existing?[{ name, description }], constraints?[] }`. Answers 202 at once; the agent's first turn runs in the background. Personal details are removed first. At most 20 starts a day. |
| `POST /api/architecture/runs/:id/answers` | same | `{ answers: [{ id, selected[], other? }] }`: every question in the open round, with options the agent offered or your own words. 202, then the agent's next turn runs in the background. |
| `POST /api/architecture/runs/:id/revise` | same | `{ text }`: ask for changes to the document; the agent writes a new version. |
| `POST /api/architecture/runs/:id/retry` | same | A run that stopped: resends a start that never came back (same key, so never a second run) or asks the agent to carry on. |
| `POST /api/architecture/runs/:id/decision` | tech lead, Head of Tech, super admin | `{ decision: approved \| changes_requested \| rejected, docVersion, comment? }`: the H2 tech sign-off on the version the tech lead read; `409 newer_version` if the agent has written a newer one since. Never by the person who started the run. A comment is required unless approved; asked-for changes go straight to the agent. |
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

### The Architecture Agent (`src/architecture/`, migration `008_architecture.sql`)

The team's Architecture Agent is a separate app (Python, on Vercel). It interviews a developer with
multiple-choice rounds, reads back every decision, then writes a 19-section architecture document that
proves 62 mandatory standards. FlightDeck runs it for requests marked **Needs architect** (they break the
pilot fence: new tables, a new app), and the tech lead signs the document off: the **H2** tech gate.

- **One key, on the server.** FlightDeck calls the agent's TDRF intake (`POST /api/tdrf/request`) and its
  session API with its own client key (`ARCH_AGENT_KEY` here, `ARCH_AGENT_CLIENT_KEY_FLIGHTDECK` on the
  agent). The browser never sees it. The agent keeps the conversation and the document. Without the key
  (render.yaml sets only the URL) the API still starts and the screen says the agent is not connected.
- **Turns run in the background.** A turn runs the model and can take minutes (the agent's limit is 300 s),
  so a start, a set of answers or a revision answers 202 at once and the page polls the run.
  `architecture_runs.busy_since` claims the run for one turn, so two people pressing at once never send two.
  A turn not back after 7 minutes (eg the server restarted while it was out) is marked failed when the run is
  next read, and **Try again** sends it again: a start under the same
  `request_id` (the agent returns the same run, never a second paid one), or "carry on" for a stopped turn.
- **Only what the agent asked.** Answers are checked against the open round the agent sent: every question
  answered, with the agent's own options or the person's own words. Requirements, own answers, revisions and
  sign-off comments pass through the same PII Shield as the Radar's context (emails, phone numbers, Aadhaar, PAN removed).
- **Who.** Developers, tech leads, the Head of Technology and the pipeline owner design. The tech lead or
  the Head of Technology signs off, never on a run they started (nobody approves their own work). Asked-for
  changes go to the agent at once, and the new version waits for a new decision. A decision names the version
  it is for, and a sign-off counts only on the version it was given on.
- Every start, set of answers, revision, retry and decision is in `audit_log` as `architecture.*`, without
  the text itself.

### Requests to POA (`src/poa/`, migration `009_poa.sql`)

People raise requests to POA (the team's Parsing & Orchestration Agent) from the Requests screen, answer
its questions and approve its plan there. POA then runs the team pipeline: architecture, Jira, coding,
testing, hand-off and hosting.

- **How FlightDeck reaches POA.** FlightDeck never calls POA itself and holds no POA token. It asks POA's
  agent in TLE's Open WebUI (model `POA_OPENWEBUI_MODEL`, default `delulu-poa`) to run one function of its
  tool (`POA_OPENWEBUI_TOOL`, default `delulu_poa`) with exact arguments, in a short chat that is deleted
  afterwards (`poaAgent.ts`). Only the tool's own result is used, and only if the model ran exactly that
  function with exactly those arguments; the model's prose is never used.
- **Every action is signed** (`poaSignature.ts`). A request's text is shown to the agent, so it could try to
  talk the agent into another action (approve, answer, cancel). FlightDeck signs each call with
  `POA_ACTION_SECRET`: an HMAC over the function name, the time and each argument. The tool refuses any
  call from FlightDeck's Open WebUI account without a valid signature for exactly that call (made in the
  last 10 minutes, used once), before anything reaches POA. Set the tool's valves `flightdeck_secret` (the
  same value) and `signed_accounts` (FlightDeck's Open WebUI account). Without the secret, FlightDeck
  says POA is not connected.
- **Who may do what** (`poaRules.ts`, the app's permission names). Anyone with "Raise a request" raises.
  People see their own requests; seats with "See every request" see all. Questions about a request (what to
  build, which project) are for the person who asked or a product owner. Approvals are never the asker's
  own: plan approval (a product owner or a tech lead), Jira confirmation, design review, and the
  architecture (the tech lead or the Head of Technology, the same people as the Architecture screen's
  sign-off). The super admin may do everything. An unknown kind of question is for the super admin only.
  Every rule is checked on the server, against the question as POA has it at that moment.
- **No personal details leave.** Titles, descriptions, answers, notes and cancel reasons pass through the
  PII Shield (`cleanText` / `cleanField`: emails, phone numbers, Aadhaar and PAN removed) before POA.
- **Live links.** A request's live address is passed on only when it is a plain `https://` address.
- `poa_requests` keeps who asked, the title and the last status seen; POA keeps the request itself. Every
  raise, answer, decision and cancel is in `audit_log` as `poa.*`.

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
cp .env.example .env            # then fill it in (see "Settings" below)
npm run db:local                # a real Postgres with no Docker (PGlite), port 5433. Leave it running.
# put the DATABASE_URL line it prints into .env
npm run credentials:generate    # makes credentials.local.json (git-ignored): one password per account
npm run db:setup                # creates the tables and the 12 accounts
npm run dev                     # API on http://localhost:8080
```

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
3. Deploy. Migrations run on every start. Check `https://<service>.onrender.com/healthz`.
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
| `OPENWEBUI_BASE_URL`, `OPENWEBUI_API_KEY` | for the Radar | | TLE's Open WebUI (https only). |
| `PROJECT_MEMORY_URL` | for the Radar | | `https://project-memory-ten.vercel.app/mcp`. A pasted `?project=` is read too. |
| `PROJECT_MEMORY_KEY` | for the Radar | | The Radar's key (role `radar-agent`). |
| `PROJECT_MEMORY_PROJECTS` | | `alumni` | For example `alumni,trainers_portal_android`. |
| `POA_ACTION_SECRET` | for requests to POA | | 32+ characters. Signs every action; the same value as the `delulu_poa` tool's valve `flightdeck_secret`. |
| `POA_OPENWEBUI_MODEL` | | `delulu-poa` | POA's agent in Open WebUI. |
| `POA_OPENWEBUI_TOOL` | | `delulu_poa` | Its tool's id in Open WebUI. |
| `RADAR_CRON_TOKEN` | for the daily schedule | | 32+ characters. The same value as the GitHub repository secret `RADAR_CRON_TOKEN`. |

## Other commands

| Command | What it does |
|---|---|
| `npm run agents:sync` / `agents:check` | Creates or updates the six Radar agents in Open WebUI from `src/radar/radarAgents.json` and checks that each one answers. The FlightDeck app keeps a copy of this file for its labels, so change both together. |
| `npm run user:password -- <username>` | Gives one account a new random password, signs it out everywhere, and updates `credentials.local.json`. Use it when someone forgets a password they changed themselves; the file does not know passwords people picked in the app. |
| `npm run db:migrate` | Applies new SQL files in `migrations/`. The server also does this when it starts. |

## Keeping secrets safe

- `.env` and `credentials.local.json` are git-ignored. Never commit them, paste them into chat or
  tickets, or send them to an AI.
- Give each person only their own line from `credentials.local.json`. The super admin password is for
  the owner only.
- If a key leaks, rotate it. Open WebUI: create a new API key. Project memory: ask the team for a new
  Radar key. Then update the value in Render's dashboard.
