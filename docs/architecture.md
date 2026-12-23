# How FlightDeck is built

For engineers new to this repository. Read this first, then [agents.md](agents.md).

```mermaid
flowchart LR
  P[People in the app<br/>Vercel] -->|REST, bearer token| API[FlightDeck API<br/>Render, this repo]
  J[People in Jira] <-->|two-way sync| API
  API --> DB[(Neon Postgres)]
  API -->|one job at a time| O[Open WebUI<br/>FlightDeck’s agents]
  API -->|questions about TLE’s code| M[Project memory<br/>MCP server]
  API -.->|optional: make repositories,<br/>read files, pull requests| G[GitHub or<br/>AWS CodeCommit]
  API -.->|optional: plain GETs| T[Test sites]
```

Dotted lines are off until somebody sets them up ([runbook.md](runbook.md)).

## The parts

| Folder | What it holds |
|---|---|
| `src/delivery/` | The delivery pipeline: the engine (Flight Control), the five delivery agents, every change people can make, its API. |
| `src/jira/` | The two-way link with one Jira project ([jira.md](jira.md)). |
| `src/checks/` | The smoke and load tests of a running site ([testing.md](testing.md)). |
| `src/radar/` | The Opportunity Radar: its agents, automations and business context. Also the clients for Open WebUI and project memory that delivery uses. |
| `src/auth/`, `src/users/`, `src/admin/` | Sign-in, seats, accounts, audit log. |
| `src/db/`, `migrations/` | Postgres access and the schema. Migrations run in order at every start. |
| `src/cli/`, `scripts/` | Commands (`npm run …`). |

## A request, from first message to released

```mermaid
stateDiagram-v2
  [*] --> analyse
  analyse --> clarify: something is missing,<br/>or it was asked before
  clarify --> analyse: answered
  clarify --> cancelled: “it is the same”
  analyse --> brd_review
  brd_review --> analyse: changes asked
  brd_review --> interview: needs a design
  brd_review --> plan: small change
  interview --> design --> design_review
  design_review --> design: changes asked
  design_review --> plan
  plan --> test_plan --> release_plan --> build
  build --> release: every story is done
  release --> build: stories sent back
  release --> done: QA accepts
```

The names are the `Stage` values in `deliveryRules.ts`, which also says who may do what. Agents act in `analyse`,
`interview`, `design`, `plan`, `test_plan` and `release_plan`, and in `build` when a developer asks for code.
Everything else waits for a person.

## Four rules the code keeps

1. **One way in.** Every change goes through `changes.ts`, `crewChanges.ts` or `goBack.ts`: the app’s buttons, a comment in Jira
   and an agent’s result alike. Each is one database transaction with the request locked.
2. **The history is the truth.** Each change writes its line in `delivery_events` in the same transaction. The
   lifecycle (when each stage began, how long it took, who moved it on) is worked out from those lines.
3. **The model proposes, code decides.** An agent’s answer is checked by a schema and by rules before it is used. A
   refused answer goes back with the reasons, three tries in all. Documents are put together by code.
4. **People hold the gates.** Nobody approves their own request, their own code request or their own release.
   Whoever may take a decision may take it back (`goBack.ts`), until a planned story is finished. What came after it is set
   aside, never erased: documents become *superseded*, stories *removed*, and the design decisions people made are kept.

## Jobs

`engine.ts` runs agent jobs, three at a time. A job claims its request with a token, says it is alive every minute,
and hands in its answer only if the request is still where it was. An answer that comes too late is kept on record
and not used. A job silent for five minutes is taken back and counts as a failed try. After three failed tries it
stops, says why, and waits for “Try again”. A server that shuts down gives its jobs back at once.

## The data

| Table | What it keeps |
|---|---|
| `delivery_requests` | One row a request: what was asked, its stage, the decisions, whether an agent is on it. |
| `delivery_events` | Everything that ever happened, by whom, in the app or in Jira. |
| `delivery_questions` | Rounds of questions and their answers. |
| `delivery_documents` | BRD, mockup, architecture, test plan, release plan; every version. `data` holds the hidden tests and never leaves the server. |
| `delivery_stories`, `delivery_code` | The stories, and every version of the code for each with its verdict. |
| `delivery_checks` | Smoke and load test results. |
| `delivery_runs` | Every agent job: the prompt, the answer, what it read and what it looked up. |
| `delivery_projects`, `delivery_project_notes` | New projects: where each one’s code lives, and what happened to it ([code-homes.md](code-homes.md)). |
| `jira_*` | Which item is which, what was last seen there, who is who. |

## Safety

- Keys stay on the server. The browser gets a session token and nothing else.
- Text from outside (requests, files, Jira, code) goes to an agent inside marked blocks it is told not to obey, and
  what comes back is checked. Mockups are stripped to plain page elements.
- Emails, phone numbers, Aadhaar and PAN are removed before anything is saved or sent to an agent.
- Generated code is never run on this server. It is text until a person puts it in a repository.
- The hidden tests are shown to QA, the Head of Technology and Security only, never go to Jira, and never to the
  Coding agent.
- The agents run on Gemini through TLE’s Open WebUI, so what they read leaves India. The plan to move them to a
  model in an Indian region is open.
