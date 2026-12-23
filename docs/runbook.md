# Running it

For whoever starts, deploys or looks after FlightDeck. Every setting is explained in the [README](../README.md#settings).

## On your own computer

```bash
# in flight_deck_backend
npm run local                     # API on :8080, its own database in .pglite/
# in FlightDeck
npm run dev                       # the app; it passes /api on to :8080
```

Sign in with a name and password from `credentials.local.json`. They are set again at every start. To start with an
empty database, stop it and delete the `.pglite` folder.

`npm run local` syncs with Jira every 20 seconds if the `JIRA_` settings are there. **It uses the same Jira project as
the live server.** Once the live server is on Jira too, take the `JIRA_` lines out of `.env` here, or point
`JIRA_PROJECT_KEY` at a project of your own. Otherwise the live server takes what this one writes there for new requests.
`JIRA_SYNC_SECONDS=0` is not enough: every change is still sent.

## Deploy

Render builds and starts `main` by itself when something is pushed to it (`autoDeploy` in `render.yaml`), and new
migrations run at that start. So before a merge to `main`:

1. `npm run typecheck`, `npm test`, `npm run build`. All green.
2. Make a Neon branch or note the time: Neon can go back to a moment.
3. Set new settings on Render **first**: a missing one is reported in the log at start, a wrong one stops the start and
   Render keeps the old version running.
4. Merge. Then `npm run smoke -- https://flightdeck-api-u7bf.onrender.com https://flightdeck-red-theta.vercel.app`.

### Going live with the delivery crew (migrations 011 and 012)

- `011_delivery.sql` and `012_crew.sql` add tables, columns and allowed values. The old `poa_requests` and
  `architecture_runs` tables are no longer used: each is removed if it is empty, and stays as it is if not.
- On Render: remove `POA_*` and `ARCH_*`. Add `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_PROJECT_KEY`,
  `JIRA_WEBHOOK_SECRET`, `APP_URL`. Optional: `GITHUB_*`, `CHECK_TARGETS`.
- `npm run agents:sync -- --only delivery` once, from a computer with the Open WebUI key.
- Deploy the API before the app: the app copes with an older API, not the other way round for the new buttons.
- Going back: redeploy the last version. It ignores the new tables; its own POA and Architecture
  pages fail if their empty tables were removed. Requests that are at one of the new stages
  (`test_plan`, `release_plan`, `release`) have no place in the version before this one; move them on first.

### Going live with new projects and the agents’ tools (migration 013)

- `013_code_homes.sql` only adds two tables and two columns.
- On Render add `GITHUB_TOKEN` and `GITHUB_OWNER`, and for AWS `CODECOMMIT_REGION` with a login ([code-homes.md](code-homes.md)).
  Without them everything works, but no repository can be made: the choice is kept until it can.
- `npm run agents:sync -- --only delivery` after the deploy: the new instructions name tools the old server does not have.

### Going live with the Cancelled column (migration 014)

- `014_jira_cancelled.sql` adds one column, and has Jira looked at once more for requests that are cancelled already: their
  items move from Done to Cancelled on the first pass.
- The Jira project’s board needs a `Cancelled` column ([jira.md](jira.md)). `FDT` has it.

### Going live with mockups in the real look (migration 015)

- `015_app_looks.sql` only adds one table.
- After the deploy, from the computer that has the look: `npm run looks:push -- alumni` ([looks.md](looks.md)). It writes to
  the database in `DATABASE_URL`. Until then live mockups are plain sketches and say so.

## Connect an existing repository for the Coding agent

This is for work on what TLE already has. New projects get their own repository: [code-homes.md](code-homes.md).

1. Decide which one repository, and agree with its owners. What the agent reads goes to the model.
   Files that hold keys or passwords by their name or content are never read, but do not count on that alone.
2. GitHub → Settings → Developer settings → Fine-grained tokens: this repository, *Contents* and *Pull requests* read and
   write, with an end date. If the same token also makes new repositories, see [code-homes.md](code-homes.md).
3. Protect the base branch, so nothing gets in without a review and a green pipeline.
4. The project’s pipeline runs the tests of a pull request with whatever secrets it gives them. Give it none that
   matter, and review the agent’s code before you open the pull request as you would a stranger’s.
5. Set `GITHUB_REPO`, `GITHUB_TOKEN`, and `GITHUB_BASE_BRANCH` if it is not `main`. Restart.

## Let requests be tested on a test site

Set `CHECK_TARGETS` to the test site’s address, for example `https://uat.example.com`. Only listed addresses can be
called. Never list the live site: the load test sends up to 20 users’ worth of traffic for 30 seconds.

## When something is wrong

| What you see | What it means | What to do |
|---|---|---|
| “Agent stopped” on a request | Three tries failed. The reason is next to it. | Fix the reason, then “Try again” |
| Every agent stops at once | Open WebUI is down, or its key or a model changed | `npm run agents:check` |
| “Open WebUI answered with an error (HTTP 504)” | The agent thought for over a minute, three times, also when told to think less | “Try again”. If it stays, ask for smaller stories |
| “…is the limit. It goes on tomorrow.” | A daily limit | Wait, or raise it in `deliveryRules.ts` |
| Orchestrator: “gone silent” | The server stopped during a job | Nothing: it is taken back within five minutes |
| Jira link: “Not in step” | The reason is on that page | Often the token or a permission. `npm run jira:setup` checks both |
| “JIRA_PROJECT_KEY: must be the key of a Jira project” at start | The key of an item or of an Atlassian Home project | Use the Jira project’s key, for example `FDT` |
| Smoke test: a page is not closed without a sign-in | A route lost its guard | Do not deploy. Look at `preHandler` on that route |
