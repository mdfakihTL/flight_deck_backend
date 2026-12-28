# Jira, in step both ways

For whoever sets up or looks after the link. The code is in `src/jira/`.

Each request is an epic in one Jira project. Under it:

- **One item for each gate that waits for people**, H0 to H6. It says what is decided, who signs, who signed already and
  how to decide, with the documents attached: the write-up at H1; the BRD, tech spec, acceptance criteria, test plan
  and mockup at H2; the scan summary and the new packages at H4; the test evidence and the “how to check it” guide at H5; the test evidence at
  H6. When the work comes back to a gate, its item opens again with the new version.
- **One item for each question an agent asks.** The last one, “is it live?”, has the release notes and the rollback point.
- **The stories**, once H2 is passed, with “blocks” links.

| In Jira a person… | …and in FlightDeck |
|---|---|
| makes an item in the project | it becomes a request, with its attachments read. Their text is never changed. |
| moves a gate’s item to Done, or comments `/approve` | that is their signature. At H0 the ticked needs are taken up. A gate that takes two stays open until both signed, and a comment says who is missing. At H4 with serious findings only `/approve` and a reason counts, not moving the item. |
| comments `/changes …` | at H2 the documents are written again, at H4 and H5 it goes back to Build, at H6 it means “not yet” |
| comments `/pick 1 3`, `/pick 1 3 together` or `/pick none` | at H0: these needs are taken up, each as a request of its own or all of them in this one |
| comments `/close …` or `/merge REQ-1001` | at H1: closed with that reason, or merged with that request |
| comments `/build`, then `/confirm` | at H3: the Coding agent says what it will change, and starts when the same person confirms |
| comments `/mine`, later `/pushed` | at H3: that developer builds it by hand, and says when it is on the branch |
| comments on a question’s item (`B`, `B: and why`, or their own words), or `/answer …` | the question is answered, if this person may. Anybody else’s words join the case file. |
| comments `/hold`, `/resume`, `/retry`, `/cancel …`, `/reopen` | the same as the buttons |
| comments `/back` (or `/undo`) | the last decision is taken back, by somebody who may take it, and its gate waits again |
| writes any other comment | it joins the case file, which the agents read |
| moves a story | it counts while a developer builds by hand. When the last one is in Done, the work is taken as pushed. At any other time a story moves by itself, and a person’s move is put back. |
| adds an item under a request | it joins the case file as their words. The stories come from the tech spec. |
| edits what was asked (on an item they made) | until it is opened at H1, Intake reads it again. After that it is only recorded. |

Commands work on the gate’s own item and on the epic, where they mean whatever waits now.

- **Who counts.** Decisions count only from Jira accounts the super admin has linked to a seat with that right. Anyone
  else’s move is put back, with a comment saying who can. The person who made an item can always pick, accept, change
  or stop their own request, also without a seat. Nobody reviews or certifies what they built.
- **What they saw is what counts.** A decision or answer in Jira is for what Jira showed at that moment. If FlightDeck has
  moved on since, it is not taken, and a comment says why.
- **Accounts without a seat.** Their comments are on record but agents do not read them.
- **No loops, and no false approvals.** FlightDeck compares each item with what it last saw there, and notes every
  move before it sends it. It never goes by who made a change alone: its token may belong to a person who also
  approves. So a move of its own whose answer was lost is never taken for that person’s yes. When it cannot tell the
  two apart, the move does not count and a comment asks for `/approve`.
- **“Rejected” is not a yes.** Jira files statuses like *Rejected* or *Won’t do* under done. A gate, a question or a story
  moved there is put back, with a comment on what to write instead. FlightDeck goes by the English name (`isDropped`
  in `src/jira/jiraClient.ts`): add yours there if the project’s statuses have other names.
- **Cancelled is not Done.** When a request is stopped, its item and all that was still open under it go to the status
  with “cancel” in its name, and so does a story that a new spec took the place of. What was finished stays in Done,
  and reopening brings the rest back. A board without such a status: the request goes to Done and open stories stay
  where they are. To stop a request from Jira, comment `/cancel` and the reason: moving its item there does not count.
- **`/back` counts for what stood when it was written.** When somebody decided something after that and before FlightDeck
  read it, nothing happens and a reply asks to look again. A move to Done followed by `/back` from the same person is no
  approval, also when FlightDeck reads both at once. What was split at H0 or merged at H4 cannot be taken back.
- **Nothing is lost or doubled.** A pass reads Jira first, then writes, and looks at an item again just before it
  writes over it: what a person changed a moment ago is read first. Items carry a label, and comments and files are
  remembered by id, so a write whose answer was lost is found, not repeated. An item that is older than the request is
  never taken for one of its own, even with the same label: with a new database the request numbers start again. One
  server syncs at a time (a lease in the database).
- **One refusal never stops the rest.** What Jira will not take (a file too big, no “Blocks” link type, a field the
  project requires) is skipped, the rest goes on, and the reason shows on the Jira link page. After 3 refusals that
  request rests for 15 minutes, or until it changes.
- **Deleted and hidden look the same to FlightDeck.** A gate or question that still waits is made again. A story goes on in
  FlightDeck, and no second item is made for it. When an item comes back, what people did on it meanwhile is read under
  the same rules as always. If Jira suddenly shows no items at all, nothing is taken as deleted.
- **Items of the flow before this one** (approve the BRD, approve the architecture, design questions, accept the result)
  are left as they are. Whoever does something there hears once that the request goes on in its own item.
- Items that were in the project before FlightDeck joined it are left alone.

## What Jira never shows

- **The hidden tests.** Only how many there are. QA reads them in FlightDeck.
- **The code and the Coding agent’s own notes.** Jira has the address of the pull request; the code is there and in
  FlightDeck. `FILE_NAMES` in `src/jira/wants.ts` lists every kind of document that may be attached.

## Set it up

1. Make an API token at https://id.atlassian.com/manage-profile/security/api-tokens. Everything FlightDeck
   writes in Jira shows as this account, so a separate Jira account is better later on.
2. In Jira: **Projects → Create project → Software → Kanban → Team-managed**, name `FlightDeck Test`, key `FDT`. (With
   Jira admin rights `npm run jira:setup` makes it for you.) It must be a **Jira** project. A project in Atlassian
   *Home*, with a key like `TEAML-3`, is a status page for goals and cannot hold epics, stories or files.
   Then add a column named `Cancelled` to its board, with a status of the *Done* kind, so cancelled work is not
   counted as done. (`FDT` has it.)
3. Put `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` and `JIRA_PROJECT_KEY=FDT` in `.env`, then `npm run jira:setup`. It
   checks the token, the project and its item types.
4. Set the same on Render, with a new `JIRA_WEBHOOK_SECRET` (`openssl rand -hex 32`).
5. In Jira: Project settings → Automation → Create rule. Trigger: *Work item created, updated, transitioned
   or commented* (one rule each if your plan has no combined trigger). Action: *Send web request*, POST to
   `https://<api>/api/jira/webhook`, header `X-FlightDeck-Secret` with the secret, empty body. This also
   wakes a sleeping server. Without it FlightDeck looks once a minute, but only while it is awake.
6. In FlightDeck, as the super admin, link people's Jira accounts to seats (menu → Jira link).
