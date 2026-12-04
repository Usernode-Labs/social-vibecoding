# Demo accounts

A shared sign-in a presenter uses on a call with a prospective user. The
presenter types a **door**'s name and password into the ordinary sign-in
form and lands, signed in, in a made-up community that already has a week of
history: an app the group uses, its chat, the changes that went live, and one
change waiting for the presenter's vote.

Everything in it is made up, and the pages say nothing to suggest otherwise
only because the presenter is there to say it. Nobody in a copy is a real
person, and a copy can reach no real person.

## The parts

| Part | Where | What it is |
|---|---|---|
| Scenario | `scenarios/<id>/` | The story, as data: the app (a ready-made starter), the presenter, the cast, the chat, the past changes, the app's own data and the open change (a patch). |
| Door | `demo_doors`, `doors.js` | A name (always a reserved handle, so no account can take it), a password, a scenario, how many copies to keep ready and how long a lease lasts. |
| Copy | `demo_copies`, `copies.js` | One disposable instance of a scenario: a presenter account (a test account), the cast (synthetic accounts), the app and the open change. |
| Clock | `demo-copies` in `src/workflow/clock/services.ts` | Keeps each door's pool topped up, advances copies being made, takes down copies that are done. |
| Operation | `demoCopy.propose`, `services/demo-copy-operation.js` | Opens the copy's change on the conductor, through demo mode's own proposal steps. |
| Guard | `src/middleware/demo-guard.js` | What a presenter may not do (below). |
| Admin | Admin › Demo accounts, `routes/demo-accounts.js` | Make and pause doors, change their pool, lease and password, take a copy down. |

## Why a copy per sign-in

The same door is used by several presenters, sometimes at the same moment.
A single shared account would have each presenter's vote land in the
others' demos, and a reset between calls would pull the floor out from
under whoever is still presenting. So a door never signs anybody in to a
fixed account: each sign-in **leases** the oldest ready copy
(`FOR UPDATE SKIP LOCKED`, so two sign-ins never get the same one) and gets
a session for that copy's presenter. Two presenters on one door at once are
two copies, two apps, two open changes; neither sees the other's vote.

A copy is never reset and handed out again. When its lease ends, or two
minutes after its presenter's last session ends (signing out), or when an
admin takes it down, the clock removes it: the app (as Delete does), the
cast, and the presenter account (deleted as any test account's is). Copies
waiting longer than 20 hours are replaced, so the story's "this week" stays
true. A door keeps `pool_size` copies ready, so a sign-in never waits for one
to be built; when they are all in use, sign-in answers `503 demo_busy`.

## Making a copy

1. `provision`: in one transaction, the copy row, the presenter (a test
   account with the first-run screens done, removed from the Homeroom
   community it is let into), the cast (synthetic, members of the app with
   voter standing on it only), and the app row (the scenario's starter, its
   approval rule, a private community). Its insert starts its making.
2. `app`: wait until the app is running.
3. `seed`: the app's own data through the scenario's `seedApp` (once the app
   has made its tables), then in one transaction the chat (backdated, nothing
   announced), the past changes (merged proposals numbered from 1 with their
   votes; the app's counter starts after them), and the plays.
4. `change`: the `demoCopy.propose` operation applies the scenario's patch,
   opens the change as its author's, declares its visible changes (so the
   copy gets real before and after shots), builds its preview and checks,
   and puts it up for a vote.
5. `vote`: the opening yes votes are cast.
6. `checks`: ready once the checks pass and the shots are taken (or after
   25 minutes without them).

A copy not ready within an hour is given up on and taken down.

## What a presenter may not do

Reads are open, as for anybody. Writes are refused (`403 demo_account` or
`demo_confined`) for: its password, email, username, profile and avatar;
connecting accounts, keys and tokens; deleting the account; making or
copying a project; inviting anybody; starting a conversation or adding
people to one; admin; joining or writing to any project but its own copy's;
making its copy public or changing who decides; and feedback to anything
but its own copy. The presenter's votes count on its own copy only (a test
account's vote counts only on an app a test account made).

Not covered: the phone app's `/api/v4/mobile` routes, mounted before the web
middleware. Present from a browser.

Sign-in's per-name limit (10 failed tries in 15 minutes) counts a door's
failures together, whoever typed them: a mistyped door password locks the
door for every presenter for a while. A sign-in that works refunds its try.

## Adding a demo account

1. Add `scenarios/<id>/index.js`, shaped like `volunteer-sheet`: a starter
   from `services/app-templates.js`, a cast, chat, past changes, the open
   change's patch against that starter's files, and `seedApp` for the app's
   own tables. Keep the app's SQL in a `.sql` file beside it, as
   `volunteer-sheet/app-data.sql` does: `npm run lint:sql` checks every query
   written in `src/` against the platform's schema, which has none of an
   app's tables.
2. List it in `scenarios/index.js`. `tests/demo-accounts.test.js` checks
   every listed scenario: its references, its declaration, and that its
   patch applies to its starter.
3. Make a door for it in Admin › Demo accounts.

Change a scenario's `version` when you change it: ready copies of the old
version are replaced.

## Costs to know

Each copy is a real app (a container and a database), a repository on the
code host (removing an app does not delete its repository), a preview build,
a run of the checks and a shots run. Presenters are test accounts and count
toward the 25 live ones.
