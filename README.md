# SHPE @ UIC — member app

Events, check-ins, and announcements for the UIC chapter of the Society of
Hispanic Professional Engineers.

Members sign in with their UIC email, browse upcoming events, and check in by
scanning a QR code an officer displays. Officers create events and post
announcements from inside the app.

| | |
|---|---|
| **App** | https://shpeuicapp.org — also https://shpe-webapp.web.app (Firebase Hosting serves both) |
| **API** | https://shpe-api-t7wog7usoq-uc.a.run.app (Cloud Run) |

Everything runs in one Google Cloud project, provisioned entirely by the
Terraform in [`infra/`](infra/). The only meaningful cost is the database
(~$10–13/mo); everything else scales to zero.

---

## Contents

- [How it fits together](#how-it-fits-together)
- [Repository layout](#repository-layout)
- [Running it locally](#running-it-locally)
- [How the pieces work](#how-the-pieces-work)
- [Checks](#checks)
- [Deploying a change](#deploying-a-change)
- [What is not built yet](#what-is-not-built-yet)
- [Further reading](#further-reading)

---

## How it fits together

```
Google Calendar ──► Cloud Scheduler ─┐
  (board)                            ├──► Cloud Run ────► Cloud SQL
Admin screens ───────────────────────┘    Express + Drizzle   Postgres 17
  (in-app)                                  ▲    ▲
                                   ID token │    │ Admin SDK
                                            │    ▼
Firebase Hosting ◄────── members ──► Firebase Authentication
  Expo web export
```

| Piece | Runs on | Why there |
|---|---|---|
| Database | **Cloud SQL for PostgreSQL** | Reached only through the managed socket — public IP, zero authorized networks, IAM-gated. |
| API | **Cloud Run** | The Docker image at the repo root; scales to zero, wakes in seconds. |
| App | **Firebase Hosting** | Static Expo web export served from a CDN, SPA rewrite in `firebase.json`. |
| Identity | **Firebase Authentication** | Owns passwords and sessions; the member rows and roles stay in Postgres. |
| Everything | **Terraform** ([`infra/`](infra/)) | The whole project is code; CI deploys keylessly via Workload Identity Federation. |

The app is Expo, so the same code also builds for iOS and Android. Only the web
build is deployed today.

**Tech:** Expo SDK 54 · Expo Router · React Native 0.81 · React 19 · TypeScript
(strict) · Express 5 · Drizzle ORM · PostgreSQL 17 · Firebase Auth · Vitest ·
Terraform

---

## Repository layout

```
backend/src/
  index.ts            entry point: starts the server and the calendar sync loop
  app.ts              Express app: CORS, routes, error handling, health checks
  env.ts              every environment variable, validated on import
  roles.ts            the three membership levels and the checks over them
  validation.ts       registration input rules, including the @uic.edu gate
  audit.ts            records officer changes; never fails the operation
  syncOnce.ts         entry point for a one-shot calendar sync

  routes/             one file per resource
  middleware/         requireAuth, requireBoard, requireTop8, error handling
  auth/               Firebase Admin wrapper, QR-token signing, the public user shape
  db/                 Drizzle schema, client, migrator
  calendar/           Google Calendar sync and the merge rule
  checkin/            the check-in time window
  e2e/                the seed the accessibility scan runs against
                      (local stacks only; it wipes the database first)

frontend/
  app/                screens; the file tree is the route tree (Expo Router)
    (tabs)/           home, events, check-in, profile, dashboard (board+)
    admin/            event and announcement editors, attendance,
                      member roster, and the level picker
    organizer/        the rotating check-in QR code
  components/         shared UI
  lib/                data fetching, API client, Firebase auth, roles, formatting
  contexts/           AuthContext
  constants/theme.ts  the single source of colours, radii, and shadows
  __tests__/          screen tests — never under app/, see Checks below
  e2e/                the accessibility scan (Playwright + axe), its fixtures,
                      and the SPA server it builds against
  jest.config.js      jest-expo setup and native-module mocks
  jest.setup.ts

drizzle/              generated SQL migrations (committed)
infra/                Terraform for the whole GCP project (see infra/README.md)
Dockerfile            the Cloud Run image: production deps + tsx, no build step
firebase.json         Firebase Hosting config and the SPA rewrite, plus the
                      local Auth emulator's port
.github/workflows/    CI on every push; build → migrate → deploy on main;
                      Terraform plan on infra PRs
docs/                 architecture, deployment, permissions, todo, and the
                      superpowers design specs and plans
```

A note before pruning `frontend/package.json`: several dependencies have no
`import` anywhere and are still required — `@react-navigation/*`,
`expo-constants`, `expo-linking`, `react-native-screens`, `react-native-web`,
`react-native-gesture-handler`, `react-native-reanimated`,
`react-native-worklets`, and `react-native-svg` are peer requirements of
expo-router, react-navigation, and react-native-qrcode-svg. Removing them
breaks the web export rather than the type check, so run
`npx expo export --platform web` after touching that file.

Screens never call `fetch` directly. Each resource has a module in
`frontend/lib/` exposing a hook — `useUpcomingEvents`, `useAnnouncements`,
`useMyCheckIns`, and the dashboard's `useAdminOverview`, `useMembers`,
`useRecentActivity` — and every request goes through `lib/api/client.ts`, which
attaches the Firebase ID token and turns error responses into typed `ApiError`s.

`roles.ts` exists twice on purpose, once each side. The server's copy decides
what is allowed; the app's decides what to render.

---

## Running it locally

You need **Node 22+**, a Postgres database, and the Firebase Auth emulator.
Docker gives you Postgres in a command.

### 1. Database

```bash
docker run -d --name shpe-pg -e POSTGRES_USER=shpe -e POSTGRES_PASSWORD=devpass -e POSTGRES_DB=shpe -p 55432:5432 postgres:17-alpine
```

### 2. Firebase Auth emulator

Sessions come from Firebase, so local development runs the Auth emulator —
no real Firebase project, tenant, or credentials involved:

```bash
npx firebase-tools emulators:start --only auth --project demo-shpe
```

The emulator sends no mail. It still mints the verification links, and hands
them over on request — this is how the email-verification flow is exercised
locally, with no real inbox involved:

```bash
curl http://127.0.0.1:9099/emulator/v1/projects/demo-shpe/oobCodes
```

The port it binds (9099) is set by the `emulators` block in `firebase.json`,
which is also what lets that command run at all — without it, firebase-tools
answers `No emulators to start`. Accounts live in memory only, so restarting
the emulator is how you clear the ones you made while testing. The Emulator UI
is switched off there to keep the first run from downloading it; set
`emulators.ui.enabled` to `true` if you want it.

### 3. API

```bash
cp example.env .env
```

Set these in `.env`:

- `DATABASE_URL` — `postgresql://shpe:devpass@localhost:55432/shpe` for the
  container above
- `CHECKIN_TOKEN_SECRET` — any long random string:

  ```bash
  node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  ```

- `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` and `GCLOUD_PROJECT=demo-shpe`
  so the Admin SDK talks to the emulator

Then:

```bash
npm install && npm run db:migrate && npm start
```

The API listens on port 5000. `curl localhost:5000/healthz/db` should return
`{"ok":true,...}` — that confirms it is running *and* reached the database.

### 4. App

In a second terminal:

```bash
cd frontend && cp example.env .env && npm install && npx expo start -c
```

`frontend/.env` needs `EXPO_PUBLIC_API_URL=http://localhost:5000` and
`EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR=http://127.0.0.1:9099` (the placeholder
Firebase values from `example.env` are fine with the emulator). Press `w` for
web, or scan the QR code with Expo Go.

> The `EXPO_PUBLIC_` prefix is required — Expo ignores any other name, and the
> app then fails at its first API call with no explanation. Values are baked in
> at build time, so restart with `-c` after changing them.

### 5. Make yourself a Top 8

Registering gives you a Member account (`role = 0`). Levels are `0` member,
`1` board member, `2` top 8 — and only a Top 8 can change levels, so the first
one is a database step:

```sql
UPDATE users SET role = 2 WHERE email = 'you@uic.edu';
```

It takes effect on your next request — no need to sign out. From there you can
promote and demote everyone else in the app.

---

## How the pieces work

### Accounts and sessions

**Firebase Authentication owns credentials; Postgres owns membership.**
Registration is a backend endpoint: it enforces the `@uic.edu` rule, creates
the Firebase user through the Admin SDK, and inserts the member row under the
same id. Client-side Firebase signup is disabled at the platform level
(`infra/firebase.tf`), which is what makes that rule enforceable — there is no
way to get an account except through the endpoint that checks it.

Signing in happens between the app and Firebase directly. The SDK persists the
session and refreshes ID tokens by itself; every API request carries the
current ID token, which `requireAuth` verifies with the Admin SDK before
re-reading the member's row — so promoting or deleting an account takes effect
immediately rather than whenever a token expires. Roles never enter tokens.

Signup collects a name, a gender (Male, Female, or Other), a school year
(Freshman through Senior, 5th, 6th, Graduate, PhD, or Other), one or more majors, an optional SHPE member
ID, and a UIN. Choosing **Other** for gender, school year, or major reveals a
required field for that answer in the member's own words, kept in its own
column so the main one stays a known value — "Other, no detail" and "Other,
non-binary" are different answers and stay distinguishable.

**The two nine-digit numbers are different things,** and the form says which is
which: the **SHPE member ID** is the membership number from shpeconnect.org, and
the **UIN** is the university number printed on the UIC i-card. The UIN is
unique across accounts, and is the one piece of member data a board member
cannot see — only the Top 8, through a route of its own.

**Majors are multi-select**, and the reason is what comes next rather than
record-keeping: they are stored as an array of values from a fixed list, so
"everyone studying Computer Science" is a one-line query. A major typed in as
*Other* is stored separately and stays out of that list on purpose, so nothing
can ever select on it by accident. Officers see majors only as chapter-wide
counts on the dashboard, never beside a name.

Members can add a **profile picture** afterwards from the profile tab: the app
uploads it straight to Cloud Storage with a short-lived signed URL, so the image
never passes through the API, and it then appears wherever that member is
listed. Someone without one gets their initials.

**Editing a profile.** Profile → Edit profile changes name, gender, school
year, majors, and SHPE member ID, with the same rules and messages as signup.
Choosing away from *Other* clears its free-text answer. A member who joins SHPE
after registering can add their member ID there, or clear it by leaving the
field blank. Email, UIN and role are not editable there; the API ignores them
if sent, and corrections go through the board. A new name is also copied to the
Firebase account's display name, best-effort: the database row is what the app
reads.

**Three levels**, stored as the integer `users.role` and ordered so every check
is "this level or above": `0` member, `1` board member, `2` top 8. Board members
run events and announcements; a Top 8 additionally sets other people's level,
from Dashboard → View members. Two server-side refusals keep the chapter from
locking itself out: nobody can change their own level, and the number of Top 8s
can never reach zero. See [PERMISSIONS.md](docs/PERMISSIONS.md).

### Email verification

A member has to prove they can read the address they signed up with. Firebase
sends the link — the app calls `sendEmailVerification` right after registration
— and the API reads the resulting `email_verified` claim off the ID token on
every request. Nothing is written to Postgres for this: clicking the link is
what changes the answer, and the claim is the record.

**Nothing is refused on it, and nothing prompts for it.** `requireAuth` records
the claim and lets the request through; `AuthGate` sends every signed-in
member straight to the app. The `verify-email` screen still exists and still
works — resend, re-check, sign out — but nothing routes to it automatically.
Interrupting every new member with a screen about an email that currently does
not arrive is friction with no payoff.

That is a retreat from the original design, and the reason is delivery rather
than doubt: enforcing it shipped twice and was reverted twice, because mail to
`uic.edu` is being discarded and the gate locked out members who had done
nothing wrong. See [EMAIL-DELIVERY.md](docs/EMAIL-DELIVERY.md). Restoring
enforcement is a few lines in `requireAuth`; the claim it reads has never
stopped working, and the tests for the reporting path still cover it.

Re-checking has to force a token refresh (`reload()` then `getIdToken(true)`).
The claim is baked into the token the app is already holding, so a member who
clicks the link and comes straight back still looks unverified until a new
token is minted — the screen would otherwise appear stuck.

**A send that fails is recorded, not swallowed.** Registration never fails over
an unsent email — the account exists by then, and the address cannot be
registered again — but `verificationEmailSent` carries the outcome to the
verify screen, which only claims a link is on its way when one actually left.
Without that, a member waiting on an email that never sent is indistinguishable
from one who has not checked their inbox, and nothing anywhere says which.
Note that this reports whether **Firebase accepted the send**, not whether the
message was delivered. Those are different questions, and the distinction is
not academic: this feature was reverted once because mail was accepted every
time and delivered none of the time.

**The sender is the reason it works now.** Mail goes out as
`noreply@shpeuicapp.org` through SendGrid, and authenticates — SPF, DKIM, and
DMARC all pass, with DKIM signing as the same domain the message claims to be
from. The earlier sender could not: it was `noreply@shpe-webapp.firebaseapp.com`
signed by `firebaseapp.com`, two different organizational domains, so DMARC
could never align and `uic.edu` dropped the mail silently. That is a property
of the Public Suffix List rather than a misconfiguration, and no amount of
application code could have fixed it. The measurement and the reasoning are in
[EMAIL-DELIVERY.md](docs/EMAIL-DELIVERY.md).

> **Turning this on against a tenant that already has accounts locks them out.**
> The Admin SDK's `createUser()` leaves `emailVerified` false, so every account
> predating the gate fails it — including the Top 8, the only role able to
> repair anyone else. There is no backfill script any more; the deliberate
> alternative is that affected members verify through the app like everyone
> else, which only works because the mail actually arrives now.

### Events, from two directions

Events come from **Google Calendar** or from an **officer using the app**, and
both can be true of the same event.

Officers colour an event in Google Calendar, and the colour sets its category
and point value ([`eventTags.ts`](backend/src/calendar/eventTags.ts)). The sync
pulls changes into Postgres.

When an officer edits a synced event in the app, that specific field is recorded
in `events.overridden_fields` and stops tracking the calendar. Everything they
leave alone keeps updating. It is per-field on purpose: locking the whole row
would mean one corrected typo freezes the event's *time* against every later
calendar change, which is how someone ends up somewhere at the wrong hour.

Events created in the app have no calendar id, so the sync never touches them.

### Check-in

A QR code carries a **signed token that expires in 60 seconds**, not an event
id. An id would be a bare string anyone could read off a projected screen and
reuse from home; the organizer screen re-renders the code as it expires.

**The camera runs only on that tab.** Tab screens stay mounted once visited, and
`expo-camera` has no imperative stop — unmounting `CameraView` is what releases
the device. Leaving the tab unmounts it and clears any result, so returning
gives a fresh scanner.

A scan is refused unless the event is running — from 30 minutes before it starts
until it ends — and the unique index on `(user_id, event_id)` rejects a second
scan. Each check-in stores a **snapshot** of the event's point value, so
re-tagging an event later cannot change what someone already earned.

### The dashboard

Board members and the Top 8 get a fifth tab, reporting chapter-wide engagement:
membership and event totals, cumulative check-ins and points, participation
rate, and attendance per event with a drill-down to who came.

**Recent activity** is the audit trail: every create, edit, and delete of an
event or announcement, plus every level change and every check-in an officer
adds or removes, recorded with who did it and —
for an edit — exactly which fields they touched. The actor's email and the
thing's name are snapshotted into each row, so an entry still reads after either
is deleted. A failed audit write never fails the operation it describes.

It reports **no demographics**. Gender — the one demographic still collected,
including the self-described text behind *Other* — is deliberately not selected
by any admin endpoint. The self-described value is sent only to the member who
wrote it, so the edit form can show it back to them. Age and sex at birth are no
longer collected at all. See [PERMISSIONS.md](docs/PERMISSIONS.md).

### RSVP

A member can RSVP to any event that has not started, and take it back, from
the event screen. It is a headcount for planning, so there is no capacity limit
and no waitlist, and it is private: a member sees only their own answer, never
how many others are going or who. Officers see the list on the event's
attendance screen and, once the event is over, whether each person who said
they would come actually checked in. RSVPing and cancelling both close when the
event starts. One row per member per event in `rsvps`; a second tap is a no-op,
not a duplicate. See [PERMISSIONS.md](docs/PERMISSIONS.md).

### The leaderboard

Home shows the chapter's top five by all-time check-in points, to every
signed-in member, officers included. Each place is a rank, a name, a picture
(or initials), and a total — and nothing else, by design: the API sends no id
field or email, and the rows are not pressable, so the board cannot lead to
anyone's profile. (A picture's URL does contain its owner's opaque account id,
which no member-facing route accepts.) Ties share a place and skip the next
(1, 2, 2, 4); within a tie, whoever reached the total first — their last
check-in that earned points — is listed first. Everyone tied for fifth is
shown, so the board can run past five rows. Members with no points are left
off. See [PERMISSIONS.md](docs/PERMISSIONS.md).

### Announcements

An announcement with no `published_at` is a draft: hidden from members, visible
to officers with a Draft chip. A `published_at` in the future is a scheduled
post and stays hidden until it passes.

---

## Checks

```bash
npm run typecheck && npm test
```

```bash
cd frontend && npm test && npx tsc --noEmit && npx expo lint
```

The backend suite covers the logic where correctness actually bites:
timezone handling for all-day events, the calendar merge rule, the check-in
window boundaries, UIC email matching, QR-token verification, the Firebase
auth middleware, the verification claim being reported rather than enforced,
the registration flow's rollback, the DSN → TLS mapping, the ownership check on
an adopted profile picture, the rules around a self-described gender — required
under *Other*, discarded under any other — the UIN's format and uniqueness,
which constraint a duplicate row actually broke, the guard on the Top 8 UIN
route, and the accessibility seed's refusal to run anywhere but a throwaway
local stack.

The frontend suite runs under `jest-expo`: the date conversion behind the event
form, relative-time and accent derivation, the API client's token handling and
error mapping, whether the verification link actually went out and what the
verify screen says in each case, the routing rules that guarantee an unverified
address never costs a member access, and render tests for the login and signup
screens, the self-describe field's appearance and clearing, the major
multi-select and its separate *Other*, the avatar's initials fallback, the
camera lifecycle below, and the palette's contrast on every surface text sits
on.

Neither paragraph gives a count. They used to, and every pull request that
added a test made them wrong; `npm test` reports the current number. The lists
are a sample of what matters most, not an inventory; the test files are the
inventory.

Frontend test files live in `__tests__/`, `lib/`, `components/`, and
`constants/` — **never under `app/`**, where Expo Router would treat them as
routes and pull the test library into the shipped bundle. The accessibility
scan is Playwright's, in `e2e/`. Jest stays out of it because `jest.config.js`
lists `/e2e/` in `testPathIgnorePatterns`, not because of how the files are
named, so keep that entry.

### Accessibility

Every screen is scanned by [axe](https://github.com/dequelabs/axe-core) in a
real browser, against WCAG 2.2 AA, signed in as a member and as a Top 8 — the
`a11y` job in CI, and a pull request that introduces a violation fails it. Most
of the app is behind sign-in, so the scan runs against the whole local stack
rather than a static page.

To run it locally, start Postgres and the Auth emulator (steps 1 and 2 above),
then, with `.env` set up as in step 3:

```bash
npm run db:migrate && npm run e2e:seed && npm start
```

```bash
cd frontend && npx playwright install chromium && npm run a11y
```

**`e2e:seed` deletes everything first** — every table in the schema and every
account in the emulator project — so the scan sees the same screens each time.
Because of that it refuses to run unless all three hold:

- `FIREBASE_AUTH_EMULATOR_HOST` is set and is on this machine.
- The host pg will actually dial is local. A `?host=` parameter in
  `DATABASE_URL` overrides the URL's own host, so `…@localhost/shpe?host=prod`
  counts as remote.
- The database is not Cloud SQL. The Auth Proxy serves production on
  `127.0.0.1`, which no host check can tell apart, so the seed asks the
  instance: every Cloud SQL instance has the `cloudsqlsuperuser` role, and a
  stock Postgres never does.

The accounts it creates are in `frontend/e2e/fixtures.json`, emulator-only.

Playwright builds the web export into `frontend/e2e/.dist` — never `dist/`,
which is what Hosting deploys — against the local API, and serves it with a
small server that applies Hosting's `**` rewrite (`frontend/e2e/serve.mjs`), so
deep links load. Every run builds fresh; it never reuses a server already on
the port, which could be serving an older build than the code under test.

A failure names the rule, the screen, and the element's markup. Contrast that
axe *cannot decide* — text over the header gradient, icon-font glyphs — is
listed per screen and raised as a warning on the pull request, not a failure;
check those by hand. `frontend/e2e/a11y-allowlist.ts` exists for the rare false
positive and is meant to stay empty. An entry names one rule and one element by
its `testID`, never a CSS selector — react-native-web's class names are
generated and shared — and needs a reason a reviewer could disagree with.

Contrast is decided in one place: every text colour in
`frontend/constants/theme.ts` clears 4.5:1 on every surface, checked by
`theme.test.ts` without needing the stack. The brand orange and teal do not
clear it against white in either direction, so they are fills only;
`orangeDark` and `tealDark` carry text — and anything else that has to be
seen. A white icon that carries meaning needs 3:1 against its fill (WCAG
1.4.11), which axe does not check, so the active tab tile and the check-in
success mark sit on the dark partners too. Placeholders use `textFaint`.

On the web, **use `aria-*` props, not `accessibilityState`**, for checked,
disabled, and the like. react-native-web ignores `accessibilityState` on
ordinary views, so a radio built with it is announced as unchecked no matter
what it shows. **A state needs a role to mean anything:** `aria-disabled` on a
view with no role tells a screen reader nothing, and only silences axe's
contrast check. A dimmed placeholder therefore has to be a disabled control,
announced as unavailable, not a dimmed view.

---

## Deploying a change

Push to `main` and GitHub Actions does the rest, in order: build the Docker
image, push it to Artifact Registry, **run the migrations as a Cloud Run job**
(a schema that cannot apply fails the pipeline before any new code serves
traffic), deploy the API, then build and deploy the web app. The web deploy
waits for the API deliberately, so the app is never newer than the server it
calls.

The workflow authenticates through Workload Identity Federation — there are no
service-account keys anywhere, in CI or otherwise.

[DEPLOYMENT.md](docs/DEPLOYMENT.md) covers the architecture, first-time
project setup, and a troubleshooting table.

---

## What is not built yet

Stated plainly, so nothing here is mistaken for broken:

- **The first Top 8 is a SQL step.** Everything after it is done in the app.
- **Notifications, privacy settings, Google sign-in.** Laid out in the
  design but never built, and not shown in the app.
  (Google sign-in has a real constraint now: platform-level signup is disabled
  to protect the `@uic.edu` rule, so federated sign-in needs pre-linked
  accounts or a blocking function first.)
- **Changing email or UIN from the app.** These are identity
  fields; the board corrects them in the database.
- **Password reset and account deletion.** Firebase Auth makes password-reset
  email an achievable next step.

---

## Further reading

- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** — hosting, outstanding setup,
  free-tier limits, troubleshooting
- **[docs/PERMISSIONS.md](docs/PERMISSIONS.md)** — the full endpoint matrix and
  where each rule is enforced
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — diagrams of how the code,
  the infrastructure, and the deploy pipeline fit together, plus why the built
  system differs from what was originally planned
- **[docs/TODO.md](docs/TODO.md)** — what is outstanding, and who has to do it
- **[migration.md](migration.md)** — the record of the move off Vercel, Render,
  and Neon, bugs and all
- **[docs/superpowers/](docs/superpowers/)** — design specs and execution plans.
  Several describe stacks this project has since left; those carry a
  **SUPERSEDED** banner and are kept as history, not as guidance
