# A community with more than one app

What a community that owns several projects is, on every layer. Read this
before changing anything that goes from a community to its app, a public
link, an app's email or what one app may read from another. The rules people
see are at the top; the owner of each part is named beside it.

## The rules

1. **Nothing that exists changes.** A community with one app reads and works
   as it always has. It changes only when somebody adds a second app or asks
   for a public link.
2. **New apps only.** An app joins a community when it is made. A project
   that already has a community of its own never moves into another.
3. **Up to eight apps** in one community (`COMMUNITY_APPS_MAX`).
4. **One set of people.** Everybody in the community is in every app of it,
   and every app is for the same audience. Nothing is invited to, joined or
   opened up one app at a time.
5. **One rule per app.** A new app starts with a copy of the first app's
   approval rule and its group changes it later, as any project does.
6. **Adding an app, a public link and one app reading another are votes.**
   Somebody alone in their community has nobody to wait for, so theirs
   happens at once.
7. **A public link opens one app, for looking.** No account, no name, and
   nothing else of the community. Any member turns it off at once.

## Data model (migration `community-apps`)

- **The first app is the community's face.** Its name, icon, hub, discussion
  and invite links are the community's. `apps.home_app_id` is NULL on it, as
  it is on every app made before this.
- **`apps.home_app_id`** on every other app of the community points at the
  first one. It is set by the INSERT and never changes (a trigger refuses).
- Both share **`apps.community_id`**, so `community_members` is the one list
  of who is in the community.

Three triggers hold rule 4, so that no path that writes people or audience
can forget it:

| Trigger | What it keeps |
|---|---|
| `apps_follow_home` | An added app has its first app's community and audience, whatever is written |
| `apps_home_audience` | A change of the first app's audience reaches the added apps |
| `app_collaborators_follow_home` | The first app's people are the added apps' people |

What follows for a query:

- **From an app to its community** (`m.community_id = a.community_id`):
  nothing to do.
- **From a community to its app** (`a.community_id = c.id`): add
  `a.home_app_id IS NULL`, or it answers one row per app.
- **Who may open an app** stays `app_collaborators`, app by app, and is right
  by the triggers.
- **A route that manages people** (joining, leaving, invites, collaborators,
  audience) acts on the first app: `communityApps.homeOf(pool, app)`.

Deleting the first app is refused while the community has others
(`has_other_apps`). Deleting an added app leaves the community and its
members alone.

## Who decides

A community-wide question (add an app) is asked on the first app and goes by
its rule. A question about one app (its public link, what may be read from
it) is asked on that app and goes by that app's rule.

- `creator` in an added app's rule is the community's creator: the first
  app's `created_by`, not whoever asked for the added one.
- A group an app keeps ("You and other organizers") belongs to the
  community. An added app's rule reads the group from the added app when it
  keeps one itself, else from the first app. Never from another added app:
  that would let one app's change decide who approves another's.

Each question is a governance row in `issues`, decided by the
governance-proposal machine (`src/workflow/governance-proposal/`), with no
pull request and no deploy:

| Kind | Asked on | What a yes does |
|---|---|---|
| `community_app` | the first app | makes the app (`services/community-apps.js`) |
| `app_link` | the app | turns the link on (`rules/app-links.ts`) |
| `app_connection` | the app being read | lets one other app read one thing (`rules/app-connections.ts`) |

`services/community-decisions.js` files all three. Proposing is not a yes
(`rules/governance-rules.ts`), with one exception it owns: when the asker is
the only member, their yes is cast with the question, because the rule would
otherwise ask them to approve their own request on a second screen.

## Adding an app (owner: services/community-apps.js)

`POST /api/apps/:slug/apps` files the question. The yes queues
`communityApps.make`, which inserts the app once (`apps.added_by_issue_id` is
unique) with `home_app_id` set, a copy of the first app's rule, and its
description or template; the insert starts its making like any other app's
(`src/workflow/app-creation/`). It counts against the community's eight, not
against anybody's own app slots, and still against the server's cap.

## Public links (owner: services/app-links.js)

`app_public_links` holds at most one live link of each kind for an app:

- **`code`**: `/s/<code>` on Homeroom shows the app's name and its one line,
  then opens the app at its own address with a cookie that names the link.
  Its code can be replaced, which stops the old one.
- **`address`**: the app's own address opens for anybody.

The app stays `view_visibility = 'private'`. Only the gate at the app's
address (`services/edge-gate.js`) reads the links, so the directory, feeds,
notifications and every other surface still treat the app as private. A
visitor reaches the app as a guest: the same guest token a public app's
visitor has, no name, and every write from a browser refused.

Turning a link off is not a vote: any member, at once.

## Email an app sends (owner: services/app-mail/)

An app asks Homeroom to send. It never sees an address, and its people
subscribe and unsubscribe on Homeroom's own pages. Each community is its own
Amazon SES tenant, so one community's complaints pause that community alone.
Off until an admin sets the keys. A complaint about a newsletter is kept in
`app_mail_subscribers`, never in `mail_suppressions`, which also stops
sign-in codes.

## Connected apps (owner: services/app-connections.js)

An app's dapp.json says what it `offers` and what it `reads`. A read works
once the group of the app being read has said yes, only inside one
community, only as a GET, and only through Homeroom, which signs the call.

## Suggested apps (owner: services/suggested-apps.js)

A template's dapp.json may name up to four other templates it goes well with
(`suggests`). They are offered on the template's page, carried through Make
it, and offered again on the new community's hub. Nothing is ticked for
anybody.

## Not in this version

Documents and videos as things a community owns; moving an existing project
into another community; a name for the community apart from its first app.
