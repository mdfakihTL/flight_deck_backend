# Context and memory

Models remember nothing between two calls. Everything an agent knows is put together fresh for each job by
`gather.ts`, the same way for all five delivery agents.

## What every job is given

| Block in the prompt | Where it comes from | What it is for |
|---|---|---|
| `<case_file>` | This request’s own answers, approvals, change requests and comments, newest 60 | So nobody has to say a thing twice, and what a person decided stays decided |
| `<memory>` | The team’s **project memory** (an MCP server with a graph of TLE’s code), asked one short question that fits the agent | What TLE already has: screens, APIs, tables, conventions |
| `<context>` | **Business context**: notes and files the super admin added on the Radar. Pinned ones always, others by full-text search | How TLE works, its words and rules |
| `<past_requests>` | Earlier requests like this one, by full-text search, with what was decided | So the same thing is not decided differently, or built twice |
| `<projects>` | FlightDeck’s own record of **new projects**: what each is, whether its code lives on GitHub or in-house AWS, and what was pushed when | So every agent knows where the code is, also before the team’s project memory does ([code-homes.md](code-homes.md)) |

On top of these come the documents the job works from, for example the approved BRD for the Testing agent.

- **The question to project memory** is different for each agent (`memoryQuestion` in `deliveryAgents.json`). For a job
  on one story it is about that story, not about the whole request. Only the title and a short summary are sent,
  cleaned of personal details, never the whole request.
- **When project memory does not answer**, the job goes on without it and says so. POA then never marks anything as
  “already there”.
- **One exception: the mockup.** POA draws it right after reading, from what it just wrote down and the markup of the
  screen it changes ([looks.md](looks.md)). It gets no other blocks.
- **Limits.** Each block has a size limit, so one long file cannot push out the rest.

## What an agent looks up by itself

The blocks above are where a job starts. If something is missing, the agent uses its tools: a table, an API, a file of the
repository, an earlier request ([agents.md](agents.md#their-tools)). What the tools said stays in the conversation when
an answer is refused and written again, so nothing is looked up twice.

## What is kept

`delivery_runs` stores for every job, also one whose answer was refused, the prompt, the answer, the question to project memory with its reply and
confidence, which business context was used, which earlier requests, and every look-up with a tool. In the app it is under “What the agents
read” on each request. The Orchestrator page shows how often each agent had something from each source.

## Who may see what

- POA’s words go straight to the person who asked. If that person may not see other people’s requests, POA gets only
  the name and stage of those, not what they were about. The same goes for projects: only the name of another person’s
  project, never its repository or its history.
- The Coding agent never gets the hidden tests. When its code fails one, it hears what is wrong, not which test said so.
- What a job read is shown only to seats that follow every request.

## The Radar’s agents

They get their card, project memory and business context in the same way (`src/radar/runRoutes.ts`,
`automationRunner.ts`). They have no case file of a request; a card’s own history takes its place.

## Add something

- **A new source for every agent:** add it in `gather.ts`, `Gathered` and `sharedBlocks` in `shared.ts`. The test
  “gives every agent the same four sources” in `test/crewFlow.test.ts` shows what to extend.
- **A fact all agents should know:** add it as business context in the app. No code needed.
