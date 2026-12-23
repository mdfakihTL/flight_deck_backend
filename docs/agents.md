# The agents, and who runs them

For engineers and tech leads. The flow they work in is in [architecture.md](architecture.md); what they are given
is in [context-and-memory.md](context-and-memory.md).

## Flight Control, the orchestrator

Flight Control is not an AI. It is `engine.ts` and the rules in `deliveryRules.ts`. It decides whose turn it is,
starts one agent job at a time on a request, checks the answer, and moves the request on or stops at a person.

| It… | How |
|---|---|
| starts the right agent | by the request’s stage, or in build by the code a developer asked for (`jobFor` in `jobs.ts`) |
| checks every answer | a schema, then the job’s own rules; refused answers go back with the reasons, three tries. When Open WebUI’s gateway drops an answer because the agent thought for over a minute, the next try thinks less and goes on from what was looked up |
| tries again | up to three times, waiting longer each time; then it stops and says why |
| takes back a silent job | after five minutes without a sign of life; this counts as a failed try |
| sends code back | from the Testing agent to the Coding agent, at most twice; then a person decides |
| keeps costs in hand | daily limits: 400 agent jobs in all, 200 for one person’s requests, 80 for one request |
| lets everyone see | the Orchestrator page, from `GET /api/delivery/crew` (`crew.ts`): each agent’s work, queue, results and what it read, and a list of what needs somebody |

## The delivery agents

All five run in TLE’s Open WebUI on Gemini 3.8 Flash. Each has **its own instructions** in
`src/delivery/deliveryAgents.json`: who it is, its jobs, its tools, how it works and what it never does. The house rules,
which are the same for all five, come after that.

| Agent | Jobs | What code checks before it counts | What it cannot do |
|---|---|---|---|
| **POA** (`flightdeck-poa`) | Read the request and write the BRD, draw a mockup, split into stories | Quotes are really in the request; “already there” only with proof from project memory; every must and should has a story; no circular waits; a mockup is made of the application’s own classes ([looks.md](looks.md)) | Approve anything |
| **Architecture** (`flightdeck-architect`) | Interview the team, write the architecture | Every decision and every known standard is answered; every requirement is traced; all sections and diagrams are there | Skip the read-back of decisions to a person |
| **Testing** (`flightdeck-tester`) | Write hidden acceptance tests before any code, plus a smoke test, a load test and steps to accept; read the code for a story | Every must and should has a test, every story a test of what must not happen; “met” needs a quote that is really in the code; no words of a hidden test in what it tells the build side; the verdict is worked out by code | Run code. Its verdict comes from reading |
| **AWS DevOps** (`flightdeck-devops`) | Write the release plan: AWS changes, settings, database steps, dev → UAT → production, roll back, alarms, cost | Every environment is there in order, every step has an undo, India regions only, no claim that something was done | Touch AWS. It has no access; people carry out the steps |
| **Coding** (`flightdeck-coder`) | Write the code and unit tests for one story, when a developer asks | Whole finished files, a unit test for every criterion, paths inside the repository, no secrets (a test may name a made-up database on localhost), no pipelines, containers or lock files, a package list only in a new project, at most 12 files and 8 new packages (30 in the first story of a new project), and only files it saw whole are replaced (`repoRules.ts`) | Merge, release or run anything |

## Their tools

An agent can look things up while it works. Every tool only reads. FlightDeck runs the tool, not Open WebUI: the agent
asks, FlightDeck checks the question, looks it up with its own login, and hands back the answer
(`src/delivery/tools/`). So the boxes for tools in Open WebUI stay empty; the list is on the Orchestrator page.

| Tool | What it looks at | POA | Architecture | Testing | AWS DevOps | Coding |
|---|---|:-:|:-:|:-:|:-:|:-:|
| `ask_project_memory` | A question to the team’s project memory | ✓ | ✓ | | ✓ | |
| `find_similar_feature` | A feature TLE already has | ✓ | ✓ | | | |
| `look_up_table` | One database table | | ✓ | | | ✓ |
| `look_up_api` | One API and the code behind it | | ✓ | ✓ | | ✓ |
| `search_project_code` | TLE’s code, by words | | | | | ✓ |
| `what_a_change_touches` | What else uses a method | | | ✓ | | |
| `find_existing_tests` | Tests that are already there | | | ✓ | | |
| `search_business_context` | The notes on how TLE works | ✓ | | ✓ | | |
| `find_past_requests` | Earlier requests and their decisions | ✓ | ✓ | | ✓ | |
| `read_standards` | The wording of TLE’s standards | | ✓ | | | |
| `list_code_files`, `read_code_file` | The project’s repository, as it is now | | ✓ | ✓ | ✓ | ✓ |

- **Limits for one job:** 16 look-ups in all, a smaller number for each tool, 8 at once, 24,000 characters an answer.
- **A tool that fails** never ends the job: the agent is told, goes on, and says what it could not check.
- **On record:** every look-up is kept with the job and shown on the request, under “What the agents read”.
- **Code stays with those who read code:** an answer that copies lines of a repository file into a document goes back.

## A story with the Coding agent

1. A developer or tech lead presses “Ask the Coding agent” on a story, or comments `/build` on it in Jira.
2. For a new project its private repository is made first ([code-homes.md](code-homes.md)). With a repository the agent
   picks up to 12 files to read, and can open more while it writes. Without one it works from the documents and project
   memory, and says what it had to assume.
3. The Testing agent reads the code against the hidden tests and looks for security problems. On a clear failure the
   code goes back with what is wrong, never with the test itself. At most twice.
4. A person other than the one who asked reviews it: approve, or ask for changes. Approving code with a failed verdict
   needs a written reason, which stays in the history.
5. With a repository, “Push to GitHub for review” (or CodeCommit) puts it on `feature/REQ-1001-S1` with a pull request. The project’s own
   pipeline and reviewers take it from there. FlightDeck never merges, never writes over a file it did not read, and
   stops when people have worked on that branch since.

A developer can also build a story by hand: move it as usual, in FlightDeck or in Jira.

## Was it asked before?

- **While typing** a new request, the form lists earlier requests that share most of their words (`similar.ts`; plain
  counting, no AI).
- **When POA reads it**, it compares the request with earlier ones. If it is the same, or TLE already has all of it, the
  request stops and asks. “Yes, the same” ends it and points to the earlier request, and the earlier one’s history says
  who asked again. “No” goes on, and it is not asked twice. Only the
  later request asks about the earlier one, and the answer has to be one of the two options, not free words.

## Change or add an agent

1. Edit `src/delivery/deliveryAgents.json`: `job` (instructions), `memoryQuestion`, `baseModel`. Its tools are in
   `AGENT_TOOLS` in `tools/catalogue.ts`; a test checks that the instructions name exactly those.
2. `npm run agents:sync -- --only delivery` updates Open WebUI and checks that each one answers.
3. For a new agent also: its id in `AgentId`, a stage or trigger in `deliveryRules.ts`, a job in `jobs.ts` with its
   schema and checks, its name in `jobTools.ts`, its jobs in `crew.ts`, and tests with a stand-in in
   `test/deliveryFakes.ts`.
