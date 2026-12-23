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

For each request the Testing agent writes a smoke test and a load test into the test plan. In build and release, a
developer, tech lead or QA runs them from the request’s page against a **test site** on the server’s list
(`CHECK_TARGETS`). They are plain GETs without a sign-in: at most 8 pages, or 20 users for 30 seconds. The result is
kept with the request. QA cannot accept a result while the last smoke test of any site on that list failed, and the
history says so when none passed since the result came to QA.

The hidden acceptance tests are Given/When/Then text. The Testing agent judges them by reading the code. Running them
is up to the project’s own pipeline and to QA on the test site.

## Writing tests here

- Whole flows go through the API: `test/deliveryPipeline.test.ts` and `test/crewFlow.test.ts`.
- `test/deliveryFakes.ts` has a good answer for every agent job; `chat.set('code', …)` replaces one.
- `test/fakeJira.ts` is a Jira that people can work in: move, comment, edit, delete.
