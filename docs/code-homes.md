# Where the code of a new project lives

For whoever looks after FlightDeck, and for tech leads. When a request is about something new, FlightDeck asks where
its code should live, makes the repository there, pushes approved code to it, and lets every agent know.

## What happens, step by step

1. **The Requirements agent sees that it is a new project** and gives it a short name, for example `visitor-log`.
2. **After H2**, before the first branch, the AWS DevOps agent asks the tech lead: *GitHub or in-house AWS (CodeCommit)?*
   It can be answered in the app or in Jira. The choice is written down as a project (`delivery_projects`).
   If a project it may be about is here already, the first choice is *The same project: “visitor-log”*.
   For a project on GitHub it then asks *where it will run: Vercel or in-house AWS?*, once for each project (see below).
3. **The private repository is made** there at once. If that place is not connected, the choice is kept and the code stays in
   FlightDeck.
4. **The story branch** is made, for example `feature/req-1001-visitor-log`, with the spec pack in `.pipeline/`. The hidden
   tests are never in it.
5. **After the build** the code is on that branch, the spec pack is gone from it, and a pull request is open. The packages
   the code needs are in its `package.json` (see below).
6. **When the reviewer approves at H4** (with a reason, if there are still serious findings, or if the change does not build),
   FlightDeck merges the pull request in a repository **it made**. In a repository of
   the team’s it never merges: the pull request stays a draft, and the developer says when it is merged.
7. **Every agent reads the project’s record before its next job**: where the code is, and what was pushed when. A later
   request about the same project works in the same repository.

## One project, one repository

One message often asks for several things about the same new project. Each becomes a request of its own, and they share
the project:

- **The question is asked once**, on the first request that gets there. The others say “Waits for the answer on REQ-…”.
- **They are built one after the other.** The next one gets its branch when the one before is merged at H4, stopped or
  closed, so it starts from that code. Until then it says “Waits for REQ-…, which is being built in the same project”.
  Nobody has to press anything: it goes on by itself.
- **One that is sent back after its merge waits too**, before the first line of its fix is written: another request may be
  in the middle of its build. Of two that were both sent back, the older one goes first. A hand-built one never waits.
- A bug, or a request with the priority *urgent*, does not wait. One that is on hold and has no branch yet lets the others
  pass. If the one that is being built is on hold or stuck, the others wait: resume it or stop it.
- **Nobody’s merged work is taken back.** Agents write whole files. Before FlightDeck writes or publishes code, it compares
  each file with the project as it is now. If somebody changed one of them since, the story is written again from the new
  code, and the case file says which files and which stories. If the branch began before that change, the work goes on in a
  new branch with `-r2` at the end, and the old pull request can be closed. A branch with a commit of a person on it is
  left as it is: it stays, and git compares it at the merge. A file that is in the project is never deleted because an
  agent’s earlier version had one of the same name.
- **When the names differ** (the agents called one `desk-flow` and the other `desk-booking`), the tech lead is asked whether
  it is the same project.

### Move requests that got repositories of their own

Before 24 December 2026 each request of such a message got its own repository. This puts them together:

```
npm run project:move -- desk-flow REQ-1003 REQ-1004
```

It works in the database of `DATABASE_URL`, so check which one that is. It moves requests between the branch step and
their review (H4), all of them or none, and only if nothing of them is merged yet. They start again at the branch step in the repository of `desk-flow`. What was
approved at H1 and H2 stays, and a request on hold stays on hold until somebody presses Resume; **code that agents wrote for them elsewhere is not taken along and is written again**. It names the
repositories that no request needs any more. FlightDeck never deletes a repository: look into them, then delete them
yourself.

| | GitHub | In-house AWS (CodeCommit) |
|---|---|---|
| Repository | Private | Private to the AWS account |
| Branches at the start | `main` | `master`, `uat`, `dev`, as TLE’s standards ask |
| Work starts from | `main` | `dev` |
| Pull request in a team’s repository | A draft. On GitHub’s free plan private repositories have no drafts: then its title starts with “Draft:” | CodeCommit has no drafts: its title starts with “Draft:” |

## New packages

Agents never write `package.json` in a project that exists. They name what they need, and FlightDeck adds it. This
happens only in repositories FlightDeck made that have a `package.json` in the main folder.

- **What is added:** what the agents named, what the code imports, and what the scripts in `package.json` start (`next`,
  `eslint` and so on), if it is not listed yet. The first time this includes what the code of earlier work imports.
  TypeScript projects also get the `@types/…` package of anything that brings no types.
- **Which version:** the newest one on npm at that moment, as an exact number. What is listed already keeps its version.
- **Who decides:** the reviewer. At H4 the app and the item in Jira list each package with its version and why it is
  needed. Approving the change adds them. Sent back, the list is worked out again.
- **What needs a reason to approve:** a name npm does not know (it is not added), one with under 5,000 downloads a week, one
  its makers gave up, one that does not come from npm, and one whose exact version does not fit another package in the
  project.
- **Every new package is listed,** also the ones a new project starts with and the ones a person pushed to the branch by
  hand. After such a push FlightDeck adds nothing itself; it lists what the branch brings, with the same warnings.
- **Locked versions:** if the project has a lock file, only npm can write it. Then nothing is added, and the reviewer sees
  the command a person has to run.
- **Projects with Python, PHP or another language in them:** only what TypeScript and JavaScript files import is looked up,
  so that a Python package never becomes an npm package of the same name. What was named and left out is listed too.
- **An app in a folder with its own `package.json`:** FlightDeck adds nothing for it. It looks after the list in the main
  folder only.

FlightDeck asks `registry.npmjs.org` and `api.npmjs.org`, without a login, and sends only the name of the package. It
never installs or runs one. If npm does not answer, the job tries again and then waits for Resume.

## Does it build?

FlightDeck's server runs no code. GitHub Actions does, in the project's own repository: see [testing.md](testing.md). Here
FlightDeck reads what all checks say about a commit: Vercel's, its own run (“FlightDeck run”) and any other. It looks once a minute while a request waits at H4 or for the question after the release, and again
when somebody decides.

- **At H4** the review shows whether the change builds, in the app and on the item in Jira, with a link to the log for
  those who may see the code. If it does not build, or the build is still running, approving needs a reason.
- **In the test report** the state of the build stands in the text, next to what came of running the code and the hidden tests.
- **At the release** FlightDeck does not ask “is it live?” while the newest code of the main branch does not build. It asks
  what now: *Send it back to Build* (paste the error from the build log) or *Wait until it builds*. While a build runs it
  asks nothing. Once the code builds, also because of a later request, it asks the usual question by itself.
- **No checks, no opinion.** A project without them, and one in CodeCommit, goes on as before.
- **If the token may not read GitHub Actions,** FlightDeck goes by Vercel alone and says so at the review.
  Without Vercel it says that it does not know, there and in the question at the release.
- **When GitHub does not answer,** what was seen last counts. Nothing is ever called “builds” because nobody could look.
- **A build that does not end** is named on the request after 20 minutes. What stays the same that long is looked at every
  ten minutes, and at once when somebody decides.

## Where a project runs

The tech lead answers once for each project. The question comes before the first branch, or at the release for a project
from before this question. The answer is in `delivery_projects.runs_on`. From then on every agent knows the place, and
the release steps are for it. A project in CodeCommit runs in AWS without a question: Vercel cannot read it there.

**FlightDeck has no access to Vercel or AWS.** People connect it once and carry out the release steps.

### Connect a project to Vercel, once

1. In Vercel: **Add New → Project**, and choose the repository. A private repository of a GitHub organisation needs a paid
   plan (Pro).
2. **Members:** Vercel deploys a commit in a private repository only when the GitHub account that made it is a member of the
   Vercel team. FlightDeck commits with the account of its `GITHUB_TOKEN`, so add that one.
3. **Settings → Environments → Production → Branch Tracking:** switch off *Auto-assign Custom Production Domains*. Vercel
   puts every merge into `main` live by itself, and FlightDeck merges at H4, before anybody accepted the result.
   Switched off, the new version is built and waits until somebody promotes it after H6.
4. **Settings → Functions:** set the region to Mumbai (`bom1`). The usual one is in Washington.
5. **Settings → Environment Variables:** enter the settings and secrets for Preview and for Production. A change counts from
   the next deployment on.
6. **The database is somewhere else**, and has to be in India too. Neon has no region in India: use it for made-up data only.

## Which repositories FlightDeck can touch

Only the ones it made, and the one named in `GITHUB_REPO` for work on what TLE already has. A login may reach more; the
code never asks for them. A repository FlightDeck made carries a mark in its description, for example
`(FlightDeck REQ-1001 3f9c2ab81d04)`. If a repository with the same name exists without that mark, FlightDeck leaves it
alone and asks for another name. **Do not remove the mark** before the repository shows up in FlightDeck.

It never reads files that hold keys or passwords, going by their names and by what is in them. It never writes
pipelines, containers, lock files, hooks or editor settings. A new project may bring its first `package.json` or
`composer.json`, with plain version numbers and without scripts that start by themselves. After that FlightDeck adds
packages by the rules above.

## Connect GitHub

**On your own computer:** nothing to set. `npm run local` uses the login of the GitHub CLI (`gh auth login`). It asks for
it at every start and never saves or prints it.

**On the live server:** do not use a person’s login. Make a separate GitHub account or a GitHub organisation for it.

1. GitHub → Settings → Developer settings → Fine-grained tokens. Owner: that organisation. Repositories: all of them,
   because the new ones do not exist yet. That is why the organisation should hold nothing else.
2. Permissions: *Contents*, *Pull requests*, *Administration*, *Workflows* and *Actions*, each read and write, and *Commit
   statuses*, read only. *Workflows* lets FlightDeck add what runs the code, *Actions* lets it start the hidden tests and read
   the results. Without them it goes on, but nothing is run and the test report says so. Give it an end date.
3. On Render set `GITHUB_TOKEN`, and `GITHUB_OWNER` to the organisation. Without `GITHUB_OWNER` new repositories belong to
   the account of the token.

## Connect in-house AWS (CodeCommit)

1. Set `CODECOMMIT_REGION=ap-south-1`.
2. Give the server an AWS login in the usual way. On your own computer: `aws configure` or `aws sso login`. On Render:
   `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` of an IAM user made only for this. `aws sts get-caller-identity` shows
   whether a login works.
3. Give that login these rights and no more:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "MakeItsOwn", "Effect": "Allow", "Action": ["codecommit:CreateRepository", "codecommit:TagResource"],
      "Resource": "arn:aws:codecommit:ap-south-1:ACCOUNT_ID:*",
      "Condition": { "StringEquals": { "aws:RequestTag/made-by": "flightdeck" } } },
    { "Sid": "WorkInItsOwn", "Effect": "Allow",
      "Action": ["codecommit:GetRepository", "codecommit:GetBranch", "codecommit:CreateBranch", "codecommit:CreateCommit",
        "codecommit:GetCommit", "codecommit:GetDifferences", "codecommit:GetFile", "codecommit:GetMergeConflicts",
        "codecommit:ListPullRequests", "codecommit:GetPullRequest", "codecommit:CreatePullRequest", "codecommit:MergePullRequestByThreeWay"],
      "Resource": "arn:aws:codecommit:ap-south-1:ACCOUNT_ID:*",
      "Condition": { "StringEquals": { "aws:ResourceTag/made-by": "flightdeck" } } }
  ]
}
```

FlightDeck gives every repository it makes the tag `made-by: flightdeck`, so with this policy AWS itself keeps it out of
all others. **This policy and the whole CodeCommit part have been tested against a stand-in, not against a real AWS
account yet.** Try them on one test repository first.

There is no right to delete, or to change a setting in the list. Add an approval rule on `dev`, `uat` and
`master` as for any other TLE repository.

## The team’s project memory

FlightDeck may only **read** the team’s project memory (the graph of TLE’s code). It cannot add a project there. So:

- FlightDeck keeps its own record of each new project, and every main agent reads that before its job.
- Tell the owner of the project memory about a new repository, so they can add it.
- FlightDeck looks for it there by itself, at most every ten minutes when an agent works on the project. It looks for the
  name with `_` in place of `-`, for example `visitor_log`. Once it is there, the agents ask it questions about the
  project like about any other.

## When something is wrong

| What you see | What to do |
|---|---|
| “GitHub is not connected” | On your own computer: `gh auth login`, then start again. On the server: set `GITHUB_TOKEN` |
| “GitHub refused FlightDeck’s token” | It has run out. Start `npm run local` again, or set a new token |
| “There is a repository called … already” | Choose another name on the request |
| “AWS refused FlightDeck’s login” | Sign in to AWS again and check with `aws sts get-caller-identity` |
| “npm did not answer” | The list of new packages could not be worked out. Wait a little, then press Resume |
| “People have worked on the branch” | Somebody added a commit to the story branch. Take the build choice back and choose “I’ll build it” |
