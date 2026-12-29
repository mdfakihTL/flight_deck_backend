# The agents, and who runs them

For engineers and tech leads. The flow they work in is in [architecture.md](architecture.md); what they are given is in
[context-and-memory.md](context-and-memory.md).

The crew is the one on FlightDeck’s Crew page. Each main agent and each subagent that is a model has its own entry in
Open WebUI, `fd-<id>` and `fd-sub-<id>`, with its own instructions in `src/delivery/deliveryAgents.json`. All run on
Gemini 3.8 Flash.

## Flight Control, the orchestrator

Flight Control is not an AI. It is `engine.ts` and the rules in `deliveryRules.ts`: it decides whose turn it is, starts one
job at a time on a request, checks the answer, and moves the request on or stops at a person.

## The main agents

| Agent | Jobs | What code checks before it counts | What it cannot do |
|---|---|---|---|
| **Intake** | Sort a message; split it into needs; answer a question | “Asked before” only for a request that exists | File what the person did not tick |
| **Requirements** | Research one request; ask one thing if it must | Every finding has a source; at most two questions | Decide |
| **UX/UI** | Decide what each screen shows | Every screen of the BRD is there | Invent a field |
| **Specs & Architect** | BRD; tech spec, stories, unit tests to write first, test plan. For a new application also the architecture | Quotes are really in the request; every must and should has a story; no circular waits; inside the fence the BRD names; only standards that exist | Approve |
| **AWS DevOps** | `context.md`; the release plan | Every environment in order, every step with an undo, India regions only, no claim that something was done | Touch AWS. It has no access; people carry out the steps |
| **Coding** | Read back its plan; choose files to read | Starts only after `/confirm` from the person who asked | Work outside the story branch |
| **Testing** | Read the code against the hidden tests, turn them into programs for GitHub Actions, say why one failed | “Met” needs a quote that is really in the code; no words of a hidden test in what it tells the build side; the verdict is worked out by code | Run code itself: GitHub Actions does, away from FlightDeck ([testing.md](testing.md)) |
| **Context Agent** | Check whether a repository changed since it was last read | | Write to a repository |

## The subagents

| Subagent | Called by | |
|---|---|---|
| Duplicate Finder, Plain Words, BRD Readiness Check, Mockup Maker, Hidden Test Writer, Bug Reproducer, UAT Guide Writer, Coding Engine, Self-diff Check, Scan Explainer, Release Scribe, Schematic Writer | the agent whose job it is part of | A model of its own in Open WebUI |
| PII Shield | capture | `cleanText` in `contextRules.ts` |
| Graph Navigator, Code Map Reader, SQL Reader | agents, as tools | `src/delivery/tools/` over project memory and the repository |
| Branch Keeper, Rollback Keeper, Repo Reader | AWS DevOps, Context Agent | `githubHome.ts`, `codeCommitHome.ts` |
| Cost Meter | Flight Control | `money.ts`, `meter.ts` |
| Messenger | Flight Control | Comments in Jira. Google Chat and email are not connected |
| Test Runner | `/agent test` | `siteChecks.ts`, only against sites in `CHECK_TARGETS` |
| IT Portal Filer, Sandbox Runner | nobody yet | Need the IT portal and a sandbox. The Crew page shows them as planned |

The BRD Readiness Check scores ten points; under eight the Specs & Architect agent writes the BRD once more with what is
missing. The Testing agent sends failing code back by itself twice; then the tech lead decides.

## Later phases

DB, Security, Performance, Cloud & Cost, Work Discovery and the department agents are in Open WebUI too
(`src/delivery/plannedAgents.json`), so people can talk to them. No step calls them yet, and they say so.

## Their tools

An agent can look things up while it works. Every tool only reads. FlightDeck runs the tool, not Open WebUI: the agent
asks, FlightDeck checks the question, looks it up with its own login, and hands back the answer. So the boxes for tools
in Open WebUI stay empty. Which agent has which is `AGENT_TOOLS` in `tools/catalogue.ts`.

- **Limits for one job:** 16 look-ups for each agent, a smaller number for each tool, 8 at once, 24,000 characters an answer.
- **A tool that fails** never ends the job: the agent is told, goes on, and says what it could not check.
- **On record:** every look-up is kept with the call in `delivery_runs`.
- **Code stays with those who read code:** an answer that copies lines of a repository file into a document goes back.

## Change or add an agent

1. Edit `src/delivery/deliveryAgents.json`. A test checks that its instructions name exactly the tools it has.
2. `npm run agents:sync -- --only delivery` updates Open WebUI and checks that each one answers.
3. A new one also needs its id in `MAIN_AGENTS` or `AI_SUBAGENTS`, a job in `jobs/`, its card in the app
   (`src/data/agents.ts` or `subagents.ts`), and a stand-in in `test/deliveryFakes.ts`.
