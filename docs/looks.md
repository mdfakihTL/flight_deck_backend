# Mockups in the look of the real application

For engineers, and for whoever looks after FlightDeck. When a request changes a screen TLE already has, the UX/UI
agent’s Mockup Maker draws it on that screen as it is today, with the application’s own colours, menu, cards and buttons.

## How it works

1. `npm run looks:sync` reads a checkout of the application’s frontend and writes `looks.local/<app>.json`: its
   stylesheet (built by its own Tailwind), its icons, and the markup of every screen without the logic.
2. The Specs & Architect agent gets the list of screens while it writes the BRD, and names the one the request changes. Code checks that the
   screen is on the list.
3. The Mockup Maker gets the markup of that screen. It writes plain HTML with the same class names.
4. FlightDeck, not the agent, puts in the stylesheet and the icons (`lookPage.ts`). So the colours are the real ones. A page
   that is not made of the application’s classes goes back (`lookProblems` in `looks.ts`).
5. A dashed line marks what is new. The history says which screen the mockup was drawn on.

| The request is about | The mockup |
|---|---|
| a screen on the list | that screen, with the change in it |
| a new screen in an application on the list | the application’s look, taken from the screen the BRD says it should resemble |
| a new application | a plain sketch |
| an application without a look | a plain sketch, and the history says that it is not in the application’s own look |

## Why it does not come from project memory

Project memory knows which components and APIs a screen has, but not its markup, labels or colours. Its pictures of
screens behind a sign-in show the sign-in page.

## Take or refresh a look

```bash
npm run looks:sync -- alumni D:/alumni_portal_frontend "alumni portal"
```

First the name, the same as in project memory; then the folder; then other names people use for it. Only a whole name
counts, so a request about “alumni android” does not get the look of the web portal. It needs React,
Tailwind 3, routes in `src/App.tsx`, and `npm install` done in that folder. It only reads there. Do it again when the
application’s screens have changed, after a `git pull`. No restart is needed.

## Keep it private

**A look holds parts of an in-house application, and this repository is public. Never commit one.** `.gitignore` leaves
out `*.local`, so also `looks.local/`. Handlers, calls, remarks, email addresses and anything written as a password, key or
token are left out of the file, but look through it once yourself. The command refuses a folder git would commit. The chosen screen’s markup goes to the model in TLE’s Open WebUI.

## Where looks are kept

| Server | Where it reads looks |
|---|---|
| on your computer | `looks.local/` (`APP_LOOKS_DIR`), then the database for applications that are not in the folder |
| live | the table `app_looks` in Neon: a deploy has no such folder |

```bash
npm run looks:push -- alumni      # copies looks.local/alumni.json to the database of DATABASE_URL
```

Run it after each sync that the live server should have too. It replaces one row, needs no restart, and changes no
tables: without migration 015 it says so and stops. No route of the API sends a look out. A mockup does hold the part of
the stylesheet it uses, and is attached to the request in Jira like before.
