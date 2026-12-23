# Where the code of a new project lives

For whoever looks after FlightDeck, and for tech leads. When a request is about something new, FlightDeck asks where
its code should live, makes the repository there, pushes approved code to it, and lets every agent know.

## What happens, step by step

1. **POA sees that it is a new project** and gives it a short name, for example `visitor-log`. It asks: *GitHub or
   in-house AWS (CodeCommit)?* Someone has to pick one. “Go on with assumptions” does not work for this question. It can
   be answered in the app or in Jira.
2. **The choice is written down** as a project (`delivery_projects`). Nothing is made outside FlightDeck yet.
3. **The build starts.** When a developer or tech lead asks the Coding agent for the first code, or presses “Make the
   private repository now”, the repository is made. Until then they can still change its name or place.
4. **The Coding agent reads the repository**, writes the story, and the Testing agent checks it. A person reviews it.
5. **“Push to GitHub for review”** (or CodeCommit) puts the approved code on a branch of its own, `feature/REQ-1001-S1`,
   with a pull request. People merge it. FlightDeck never merges and never writes to the main branch.
6. **Every agent reads the project’s record before its next job**: where the code is, and what was pushed when. A later
   request about the same project works in the same repository.

| | GitHub | In-house AWS (CodeCommit) |
|---|---|---|
| Repository | Private | Private to the AWS account |
| Branches at the start | `main` | `master`, `uat`, `dev`, as TLE’s standards ask |
| Work starts from | `main` | `dev` |
| Pull request | A draft. On GitHub’s free plan private repositories have no drafts: then its title starts with “Draft:” | CodeCommit has no drafts: its title starts with “Draft:” |

## Which repositories FlightDeck can touch

Only the ones it made, and the one named in `GITHUB_REPO` for work on what TLE already has. A login may reach more; the
code never asks for them. A repository FlightDeck made carries a mark in its description, for example
`(FlightDeck REQ-1001 3f9c2ab81d04)`. If a repository with the same name exists without that mark, FlightDeck leaves it
alone and asks for another name. **Do not remove the mark** before the repository shows up in FlightDeck.

It never reads files that hold keys or passwords, going by their names and by what is in them. It never writes
pipelines, containers, lock files, hooks or editor settings. A new project may bring its first `package.json` or
`composer.json`, with plain version numbers and without scripts that start by themselves.

## Connect GitHub

**On your own computer:** nothing to set. `npm run local` uses the login of the GitHub CLI (`gh auth login`). It asks for
it at every start and never saves or prints it.

**On the live server:** do not use a person’s login. Make a separate GitHub account or a GitHub organisation for it.

1. GitHub → Settings → Developer settings → Fine-grained tokens. Owner: that organisation. Repositories: all of them,
   because the new ones do not exist yet. That is why the organisation should hold nothing else.
2. Permissions: *Contents*, *Pull requests* and *Administration*, each read and write. Give it an end date.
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
        "codecommit:ListPullRequests", "codecommit:GetPullRequest", "codecommit:CreatePullRequest"],
      "Resource": "arn:aws:codecommit:ap-south-1:ACCOUNT_ID:*",
      "Condition": { "StringEquals": { "aws:ResourceTag/made-by": "flightdeck" } } }
  ]
}
```

FlightDeck gives every repository it makes the tag `made-by: flightdeck`, so with this policy AWS itself keeps it out of
all others. **This policy and the whole CodeCommit part have been tested against a stand-in, not against a real AWS
account yet.** Try them on one test repository first.

There is no right to merge, to delete, or to change a setting in the list. Add an approval rule on `dev`, `uat` and
`master` as for any other TLE repository.

## The team’s project memory

FlightDeck may only **read** the team’s project memory (the graph of TLE’s code). It cannot add a project there. So:

- FlightDeck keeps its own record of each new project, and all five agents read that before every job.
- Tell the owner of the project memory about a new repository, so they can add it.
- FlightDeck looks for it there by itself, at most every ten minutes when an agent works on the project. It looks for the
  name with `_` in place of `-`, for example `visitor_log`. Once it is there, the agents ask it questions about the
  project like about any other. The Orchestrator page and the request show when that is so.

## When something is wrong

| What you see | What to do |
|---|---|
| “GitHub is not connected” | On your own computer: `gh auth login`, then start again. On the server: set `GITHUB_TOKEN` |
| “GitHub refused FlightDeck’s token” | It has run out. Start `npm run local` again, or set a new token |
| “There is a repository called … already” | Choose another name on the request |
| “AWS refused FlightDeck’s login” | Sign in to AWS again and check with `aws sts get-caller-identity` |
| “People have worked on the branch” | Somebody added a commit to FlightDeck’s branch. Take the files from FlightDeck and put them in by hand |
