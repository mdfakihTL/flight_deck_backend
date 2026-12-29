# How FlightDeck is built

For engineers new to this repository. Read this first, then [agents.md](agents.md).

```mermaid
flowchart LR
  P[People in the app<br/>Vercel] -->|REST, bearer token| API[FlightDeck API<br/>Render, this repo]
  J[People in Jira] <-->|two-way sync| API
  API --> DB[(Neon Postgres)]
  API -->|one job at a time| O[Open WebUI<br/>FlightDeck’s agents and subagents]
  API -->|questions about TLE’s code| M[Project memory<br/>MCP server]
  API -.->|optional: repositories, branches,<br/>pull requests| G[GitHub or<br/>AWS CodeCommit]
  API -.->|optional: plain GETs| T[Test sites]
```

Dotted lines are off until somebody sets them up ([runbook.md](runbook.md)).

## One flow, two ways to fill it

The screens, the fifteen steps and the seven gates come from the FlightDeck demo. This server runs the same flow with
real agents and answers in the same shapes, so the app has one set of screens. The super admin’s switch “Demo data”
decides what fills them: made-up data in the browser, or this server.

The steps are `STEP_INFO` in `deliveryRules.ts` here and `STEPS` in `src/domain/pipeline.ts` in the app. **Keep the two in
step.**

| Step | Who works | What comes out | Then |
|---|---|---|---|
| Capture | Intake | A change split into needs, a bug report, or an answer | **H0** the person who asked ticks what to take up, as one request or several |
| Research | Requirements | The write-up: problem, owner, size, projects | **H1** product owner: open, merge or close |
| Specs | Specs & Architect, UX/UI, Testing | BRD, mockup, tech spec with stories, test plan, hidden tests | **H2** product owner and tech lead; the stories go to Jira |
| Branch | AWS DevOps, Context Agent | Story branch with the spec pack and `context.md` | **H3** a developer: `/agent build`, or builds it by hand |
| Build | Coding | Code and unit tests, new packages, scan summary, pull request. GitHub Actions installs, migrates, tests, builds and starts it | **H4** a reviewer who did not build it |
| Test | Testing | The hidden tests run against the started project ([testing.md](testing.md)), the evidence, “how to check it” guide | **H5** QA, and the person who asked |
| | | | **H6** developer and manager |
| Release | AWS DevOps | Release notes, steps to go live, the way back | A person says that it is live; the request closes |

A bug skips the write-up and the spec: Testing traces it, and it goes straight to a `fix/` branch.

## The parts

| Folder | What it holds |
|---|---|
| `src/delivery/` | The pipeline. `engine.ts` is Flight Control; `actions.ts` is everything a person can do; `jobs/` has one file for each stretch of steps; `view.ts` puts it all in the app’s shapes. |
| `src/jira/` | The two-way link with one Jira project ([jira.md](jira.md)). |
| `src/checks/` | The smoke and load tests of a running site ([testing.md](testing.md)). |
| `src/radar/` | The Opportunity Radar. Also the clients for Open WebUI and project memory that the pipeline uses. |
| `src/auth/`, `src/users/`, `src/admin/` | Sign-in, seats, accounts, audit log. |
| `src/db/`, `migrations/` | Postgres access and the schema. Migrations run in order at every start. |

## Four rules the code keeps

1. **One way in.** The app’s buttons and a comment in Jira both call `actions.ts`. Each action is one database
   transaction with the request locked.
2. **The case file is the truth.** Each change writes its message in `delivery_events` in the same transaction.
3. **The model proposes, code decides.** An agent’s answer is checked by a schema and by rules before it is used. A
   refused answer goes back with the reasons, three tries in all. Documents are put together by code.
4. **People hold the gates.** Nobody approves what they built, one person never gives both signatures, and a decision
   can be taken back until a change is merged (`takeBack` in `actions.ts`). What came after it is set aside, not erased.

## Jobs

`engine.ts` runs agent jobs, three at a time. A job claims its request with a token, says it is alive every minute, and
hands in its answer only if the request is still where it was. An answer that comes too late is kept on record and not
used. A job silent for five minutes is taken back. After three failed tries it stops and says why; Resume tries again.

When code goes back to Build, only the stories with something to fix are written again. The Coding agent starts from their
files as they stand now and sends only what it changes; the rest stays. Of a file two stories wrote, the newest version
counts. Code that is not merged yet can be read with the same tools as the repository (`lay` in `jobs/job.ts`).

Before each job the Cost Meter (`money.ts`) looks whether the agent is paused or at its daily ceiling, and whether the
request or its department ran out of budget. A budget nobody set limits nothing. Cost is tokens at ₹175 a million.

## The data

| Table | What it keeps |
|---|---|
| `delivery_requests` | One row a request: what was asked, its step, the signatures on the open gate, what the agents worked out (`facts`). |
| `delivery_events` | The case file: every message, from whom to whom, in the app or in Jira. |
| `delivery_audit` | The black box: what people did, what was refused, what the PII Shield removed. |
| `delivery_questions` | What an agent asked one role, and the answer. |
| `delivery_documents` | Every version of everything an agent made. |
| `delivery_stories`, `delivery_code` | The stories, and every version of the code for each with its verdict. |
| `delivery_runs` | Every call of an agent or subagent: prompt, answer, look-ups, tokens, cost. |
| `floor_settings` | Agents on pause, ceilings, budgets. |
| `repo_context` | The Context Agent’s page about each repository. |
| `delivery_projects`, `delivery_project_notes` | New projects and where their code lives ([code-homes.md](code-homes.md)). |
| `jira_*` | Which item is which, what was last seen there, who is who. |

## Safety

- Keys stay on the server. The browser gets a session token and nothing else.
- Text from outside (requests, Jira, code) goes to an agent inside marked blocks it is told not to obey, and what comes
  back is checked. Mockups are stripped to plain page elements.
- Emails, phone numbers, Aadhaar and PAN are removed before anything is saved or sent to an agent.
- Generated code is never run on this server.
- **Walls** (`WALL` in `deliveryRules.ts`): hidden tests go to QA, the Head of Technology and Security only, never to
  Jira and never to the Coding agent. The Coding agent’s notes stay in the build lane. Requesters and product owners see
  no code. What a seat may not see is not sent.
- The super admin acts in a seat (`X-FlightDeck-Seat`). It counts as that seat, and the log says who it was. The header
  does nothing for anybody else.
- The agents run on Gemini through TLE’s Open WebUI, so what they read leaves India. The plan to move them to a model in
  an Indian region is open.
