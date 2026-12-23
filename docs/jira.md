# Jira, in step both ways

For whoever sets up or looks after the link. The code is in `src/jira/`.

Each request is an epic in one Jira project. Under it: one item for each question round, one to approve the
BRD (the BRD in its text, a Word file and the mockup attached), one to approve the architecture (Word and
markdown attached), the stories with "blocks" links, and at the end one for QA to accept the result (release plan
attached).

| In Jira a person… | …and in FlightDeck |
|---|---|
| makes an item in the project | it becomes a request, with its attachments read. Their text is never changed. |
| moves an approval to Done, or comments `/approve` | the document is approved, as that person |
| comments `/changes …` | the agent writes a new version |
| answers in a comment (`1A 2C`, or numbered lines), `/assume`, `/recommended` | the questions are answered |
| comments `/hold`, `/resume`, `/cancel …`, `/reopen`, `/retry` | the same as the buttons |
| comments `/back` on an approval, or on the request for the last one | that approval is taken back, by somebody who may give it, and the item waits again. A reason is needed when somebody’s work goes with it: `/back The fees are missing` |
| comments `/back` on a story whose code was approved | the code waits for a review again |
| comments `/build` on a story, with anything the agent should know | the Coding agent writes it, and the Testing agent checks it |
| comments `/approve` or `/changes …` on a story whose code waits | the code is approved, or written again. Not by the person who asked for it. |
| moves “Accept the result” to Done, or comments `/approve` there | QA accepts the result, and the request is done |
| comments `/changes S1 S2 …` there | those stories go back to build |
| writes any other comment | it joins the case file, which the agents read |
| moves, renames, adds or deletes a story | the story follows. When all are done, QA accepts the result. Adding one counts from Build on. |
| edits what was asked, before approval | POA reads it again. After approval it is only recorded. |

- **Who counts.** Approvals count only from Jira accounts the super admin has linked to a seat with that
  right. Anyone else's move is put back, with a comment saying who can. Stories may be moved by anyone on
  the project, but a linked seat is held to its own rights. The person who made an item can always answer
  POA about it, change it or cancel it.
- **What they saw is what counts.** An approval or answer in Jira is for the version or question round Jira showed at that
  moment. If FlightDeck has moved on since, it is not taken, and a comment says why.
- **Accounts without a seat.** Their comments are on record but agents do not read them. When such an account
  raises a request, only a product owner whose own Jira account is linked (or the super admin) can approve it in
  FlightDeck: otherwise somebody could approve their own request without anyone noticing.
- **No loops, and no false approvals.** FlightDeck compares each item with what it last saw there, and notes every
  move before it sends it. It never goes by who made a change alone: its token may belong to a person who also
  approves. So a move of its own whose answer was lost is never taken for that person's yes. When it cannot tell the
  two apart, the move does not count and a comment asks for `/approve`.
- **"Rejected" is not a yes.** Jira files statuses like *Rejected* or *Won't do* under done. On an approval they
  are put back with a comment on how to ask for changes; a story moved there is dropped, not done. FlightDeck goes by
  the English name (`isDropped` in `src/jira/jiraClient.ts`): add yours there if the project's statuses have other names.
- **Cancelled is not Done.** When a request is cancelled, its item and all that was still open under it (approvals,
  questions, unfinished stories) go to the status with “cancel” in its name. What was finished stays in Done, and
  reopening brings the rest back. A board without such a status: the request goes to Done and open stories stay where
  they are. To cancel from Jira, comment `/cancel` and the reason: moving the request’s item there by hand does not count.
- **Set aside is not Done.** When an approval is taken back, the stories that came from it go to the same Cancelled status, and
  the approval of the architecture waits until its next version. The next stories get new numbers, so an old item never stands
  for a new story. A board without a Cancelled status keeps the old ones where they are.
  Moving an old one back to To do changes nothing: it stays out, and FlightDeck says so there.
- **`/back` counts for what stood when it was written.** When somebody approved or took back something after that and before
  FlightDeck read it, nothing happens and a reply asks to look again. A move to Done followed by `/back` from the same person
  is no approval, also when FlightDeck reads both at once.
- **Nothing is lost or doubled.** A pass reads Jira first, then writes, and looks at an item again just before it
  writes over it: what a person changed a moment ago is read first. Items carry a label, and comments and files are
  remembered by id, so a write whose answer was lost is found, not repeated. One server syncs at a time (a lease in
  the database).
- **One refusal never stops the rest.** What Jira will not take (a file too big, no "Blocks" link type, a field the
  project requires) is skipped, the rest goes on, and the reason shows on the Jira link page. After 3 refusals that
  request rests for 15 minutes, or until it changes.
- **Deleted and hidden look the same to FlightDeck.** A story that is gone is dropped and an approval that waits is made
  again. When an item comes back, its story is what it was before, and what people did on it meanwhile is read under the
  same rules as always. If Jira suddenly shows no items at all, nothing is taken as deleted.
- Items that were in the project before FlightDeck joined it are left alone.

## What Jira never shows

- **The hidden tests.** Only how many there are. QA reads them in FlightDeck.
- **The code.** Each step of it is in the history on the request’s item; the code is in FlightDeck and, once somebody
  opens a pull request, in the repository.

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
