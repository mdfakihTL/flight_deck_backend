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
4. Merge. `https://flightdeck-api-u7bf.onrender.com/healthz` names the commit that runs (`version`): wait until it is yours, or
   press *Manual Deploy* on Render. Then `npm run smoke -- https://flightdeck-api-u7bf.onrender.com https://flightdeck-red-theta.vercel.app`.

### Going live with the fifteen steps (migrations 011 to 016)

- `016_flow.sql` moves what is there: finished requests stay finished; open ones wait **on hold** at Intake with the same
  words, and start again when somebody presses Resume. Nothing is deleted, and nothing starts by itself.
- On Render: remove `POA_*` and `ARCH_*` if they are still there. `JIRA_*`, `GITHUB_*`, `CODECOMMIT_*` and `CHECK_TARGETS` are
  optional.
- **The Jira project’s board needs a `Cancelled` column** ([jira.md](jira.md)). `FDT` has it.
- `npm run agents:sync` once, from a computer with the Open WebUI key. The agents `fd-…` stand next to the older
  `flightdeck-poa`, `-architect`, `-tester`, `-devops` and `-coder`; switch those five off in Open WebUI once the new version is live
  (done on 24 December 2026; only switched off, so they can be switched on again).
- Deploy the API and the app together: the older app does not know this API, nor the other way round.
- For mockups in the real look: `npm run looks:push -- alumni` ([looks.md](looks.md)).
- Going back: restore the Neon branch from before the deploy, then redeploy the last version. The older version does not know
  the new steps.

## Connect an existing repository for the Coding agent

This is for work on what TLE already has. New projects get their own repository: [code-homes.md](code-homes.md).

1. Decide which one repository, and agree with its owners. What the agent reads goes to the model.
   Files that hold keys or passwords by their name or content are never read, but do not count on that alone.
2. GitHub → Settings → Developer settings → Fine-grained tokens: this repository, *Contents* and *Pull requests* read and
   write, *Commit statuses* and *Actions* read, with an end date. FlightDeck runs no code of a team's own repository.
   If the same token also makes new repositories, it needs more: see [code-homes.md](code-homes.md).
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
| “Stopped after 3 tries” on a request | The reason is next to it. | Fix the reason, then Resume |
| Every agent stops at once | Open WebUI is down, or its key or a model changed | `npm run agents:check` |
| “Open WebUI answered with an error (HTTP 504)” | The agent thought for over a minute, three times, also when told to think less | Resume. If it stays, ask for smaller stories |
| “…daily ceiling” or “…budget used up” | The Cost Meter stopped it | Wait, or raise it on the Budgets page. The limits on the number of jobs are in `deliveryRules.ts` |
| “…went silent” in a case file | The server stopped during a job | Nothing: it is taken back within five minutes |
| Jira link: “Not in step” | The reason is on that page | Often the token or a permission. `npm run jira:setup` checks both |
| “JIRA_PROJECT_KEY: must be the key of a Jira project” at start | The key of an item or of an Atlassian Home project | Use the Jira project’s key, for example `FDT` |
| Smoke test: a page is not closed without a sign-in | A route lost its guard | Do not deploy. Look at `preHandler` on that route |
