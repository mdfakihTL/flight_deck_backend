# Testing

| What | Command | Needs |
|---|---|---|
| Types | `npm run typecheck` | |
| Unit and integration tests | `npm test` | Nothing: a real Postgres runs in memory (PGlite), agents, Jira and GitHub are stand-ins |
| Coverage | `npm run coverage` | At least 80% of lines |
| Smoke test of FlightDeck | `npm run smoke -- <api> <app>` | A running server |
| Load test of FlightDeck | `npm run load -- <api>` | A running local server |
| Agents answer | `npm run agents:check` | Open WebUI key |
| Jira is ready | `npm run jira:setup` | Jira token and project |

The app’s own unit and browser tests are in the FlightDeck repository.

## Smoke test

`npm run smoke -- http://localhost:8080 http://localhost:5181` checks that the API and its database answer, that the
page opens, that everything private is closed without a sign-in, and that the main pages answer with one. It only
reads, so it is safe on the live server too, for example right after a deploy:

```bash
npm run smoke -- https://flightdeck-api-u7bf.onrender.com https://flightdeck-red-theta.vercel.app
```

Set `CHECK_USERNAME` and `CHECK_PASSWORD` in your shell to include the signed-in pages there. On this computer it uses
a seat from `credentials.local.json`. A free Render server sleeps: the first call can take a minute, so run it twice.

## Load test

`npm run load` signs in and has 10 people open the main pages for 20 seconds with a short pause between pages. It
passes when 95 of 100 answers come within 800 ms and at most 1% fail. It refuses an address that is not this
computer unless you add `--test-site`. **Never run it on the live server.**

The API takes 300 requests a minute from one address (`RATE_LIMIT_PER_MINUTE`), so a load test from one computer runs
into that limit. `npm run local` raises it.

## Tests of the software that requests produce

The Hidden Test Writer writes acceptance tests, a smoke test and a load test from the BRD, before any code. Then the code is
run for real, twice, on **GitHub Actions** in the project's own repository. It never runs on FlightDeck's server.

**Before the review (H4)**, on every push. FlightDeck puts three files on the branch (`runner/` here, `.github/` there): two
workflows and the runner. A machine that is thrown away afterwards starts with an **empty Postgres** and does this:

| Step | What it does | Fails when |
|---|---|---|
| Install the packages | `npm ci`, or `npm install` when the lock file does not fit | A package cannot be installed |
| Set up the database | Prisma migrations, a `migrate` script, or the SQL files in `migrations/`; then the seed | A migration does not run on an empty database |
| Check the types | `tsc --noEmit` | The types do not fit |
| Run the unit tests | `npm test`, with that database | One fails, or there is no `test` script |
| Build it | `npm run build` | It does not build |
| Start it and open every page | `npm start`, then a GET on every page and route without a value in its address | It does not start, or one answers 500 |

There is no secret on that machine: every setting the code reads gets a made-up value. What fails goes back to the Coding
agent with the error, to the story that wrote the file, at most twice and never twice for the same failure. After that the
reviewer decides. When only the package registry was down, nothing goes back: start the run again on GitHub.

Work that people wrote by hand is never sent back by itself, and it is run only when the branch has FlightDeck's three files,
word for word. When they are missing or somebody changed them, the review and the report say so: what somebody else wrote
there does not speak for FlightDeck.

**After the merge**, before H5. The Testing agent reads the code against each hidden test, then turns the tests into small
programs: calls to the API, looks into the database, clicks on a page. GitHub Actions starts the project from the main branch
and runs them. They travel with the call that starts the run and their answer comes back encrypted, so whoever builds sees no
hidden test, in no file and in no log. A pass counts as met. After a failure the agent says whether the code or the test is
wrong: only wrong code goes back, at most twice, counted apart from the runs before the review. When reading and running disagree, or the agent gives no usable answer, a person must look.

The test report says how many tests were run, and why the others were only read. **Nothing is run** for a project in
CodeCommit, in a team's own repository, or without a `package.json` (PHP, Python), and no hidden test when there are more than
40 of them: there the report says so, and the tests are read as before. Messages to outside services cannot be checked this way either.

**The project is a stranger on that machine.** In both runs it has a user of its own (`run.mjs apart`), because GitHub's machine
is open in two places: its own log holds the call that brings the hidden tests, and everybody may write where Node lies. Every
folder but the project's is closed, and the run stops when one still is open. Docker is therefore not there for unit tests: use
the Postgres in `DATABASE_URL`.

| Where | What |
|---|---|
| `runner/` | The files that go into a project |
| `src/delivery/runFiles.ts`, `runs.ts`, `githubRuns.ts` | When they go there, what came of a run, and asking GitHub |
| `src/delivery/jobs/ran.ts` | Before the review: wait, send back, or go on |
| `src/delivery/hiddenRun.ts`, `jobs/tries.ts` | The hidden tests as programs, and what a run adds to what was read |
| `src/delivery/buildWatch.ts` | Looks once a minute whether a run is over |

From H4 on, QA, a developer or the tech lead can type `/agent test smoke`, `load` or `all`. That runs plain GETs without
a sign-in against the first **test site** in `CHECK_TARGETS`: at most 8 pages, or 20 users for 30 seconds. With no test site set
up it says so and runs nothing. QA still runs the test plan on the test site before accepting: the machine of a run has made-up data and no outside services.

## Writing tests here

- Whole flows go through the API: `test/floorFlow.test.ts` walks every step, `test/floorRules.test.ts` checks the walls, taking
  back, budgets and failures. `test/floorKit.ts` has the words for it: `k.to('h4')`, `k.gate('farah', id, 'Approve')`.
- `test/deliveryFakes.ts` has a good answer for every agent job; `chat.set('code', …)` replaces one.
- `test/runKit.ts` is GitHub Actions: `giveRuns(repo, { run: (n) => runOf('failed', ['types']) })`.
- `test/fakeJira.ts` is a Jira that people can work in: move, comment, edit, delete.
