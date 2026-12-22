# Permissions

Who can do what, and where that is enforced.

## Roles

Three levels and one unauthenticated state, stored as `users.role` — an integer,
not a roles table. It is **ordered**, so every check in the app is "this level or
above" rather than a set membership test.

| Level | `role` | Who | How you get it |
|---|:--:|---|---|
| **Signed out** | — | Anyone with the URL | — |
| **Member** | `0` | Any `@uic.edu` account | Registering. The default. |
| **Board Member** | `1` | Runs the chapter day to day | Promoted by a Top 8. |
| **Top 8** | `2` | Everything a board member can do, plus setting other people's level | Promoted by another Top 8. **The first one is made by SQL** — see [Changing someone's level](#changing-someones-level). |

**Verification is reported, not enforced.** The API reads the Firebase
`email_verified` claim on every request and hands it to the app. It refuses
nobody, and nothing in the app prompts for it. An unverified member has
exactly the access their level gives them, and is not told otherwise.

That is a deliberate retreat, not the design. Enforcing it was shipped twice
and reverted twice, both times because mail to `uic.edu` was being discarded
and the gate locked out members who had done nothing wrong — see
[EMAIL-DELIVERY.md](EMAIL-DELIVERY.md). Until delivery there is proven, the
gate costs real access and buys an assurance it cannot actually deliver.

**So the `@uic.edu` check currently stands alone**, and it is worth being
honest about what that means: it proves an address is the right *shape*, not
that the person typing it can read it. Someone can register with a
classmate's address. Restoring the check in `requireAuth` is what closes
that, and it is a few lines — the claim it reads has never stopped working.

The names live in [`backend/src/roles.ts`](../backend/src/roles.ts) and are
mirrored in [`frontend/lib/roles.ts`](../frontend/lib/roles.ts), because both
the server's decisions and the app's rendering depend on them.

A fourth caller exists that is not a user at all: the **calendar sync**, which
authenticates with the `SYNC_SECRET` header rather than a session. It has no
role and can only trigger a sync.

### Registration is the only self-service path

Anyone with a `@uic.edu` address can create a Member account. There is no
approval step and no invite. The UIC domain check is enforced on the server,
not just in the form — see `parseRegistration` in
[`backend/src/validation.ts`](../backend/src/validation.ts).

**The domain check is currently the whole gate**, and it is only half of one.
It proves an address is the right *shape*, not that the person typing it can
read it — anyone can enter a classmate's UIC address, and nothing catches it.

A verification link is still emailed on registration and the claim is still
read on every request, but nothing refuses on it and nothing prompts for it.
The intended pairing — *has* a UIC address and *controls* it — is therefore
not in force today.

That is a delivery problem, not a change of mind. Mail now authenticates
properly (SPF, DKIM, and DMARC all pass as `noreply@shpeuicapp.org` through
SendGrid) and reaches Gmail without trouble, but does not reach a `uic.edu`
mailbox. Enforcing on a channel that does not deliver locked out members who
had done nothing wrong, twice. See
[EMAIL-DELIVERY.md](EMAIL-DELIVERY.md), which also documents exactly how to
put the gate back once mail lands.

## The matrix

`—` means the endpoint does not exist for that role; the request is refused.

| Endpoint | Signed out | Member | Board | Top 8 |
|---|:--:|:--:|:--:|:--:|
| `POST /api/auth/register` | ✅ | ✅ | ✅ | ✅ |
| `GET /api/auth/me` | — | ✅ own | ✅ own | ✅ own |
| `PATCH /api/profile` | — | ✅ own | ✅ own | ✅ own |
| `POST /api/profile/avatar/upload-url` | — | ✅ own | ✅ own | ✅ own |
| `PUT /api/profile/avatar` | — | ✅ own | ✅ own | ✅ own |
| `GET /api/events` | — | ✅ | ✅ | ✅ |
| `GET /api/events/:id` | — | ✅ + own RSVP | ✅ + own RSVP | ✅ + own RSVP |
| `POST /api/events` | — | — | ✅ | ✅ |
| `PATCH /api/events/:id` | — | — | ✅ | ✅ |
| `DELETE /api/events/:id` | — | — | ✅ | ✅ |
| `PUT /api/events/:id/rsvp` | — | ✅ self | ✅ self | ✅ self |
| `DELETE /api/events/:id/rsvp` | — | ✅ self | ✅ self | ✅ self |
| `GET /api/events/:id/checkin-token` | — | — | ✅ | ✅ |
| `POST /api/check-ins` | — | ✅ self | ✅ self | ✅ self |
| `GET /api/check-ins/me` | — | ✅ own | ✅ own | ✅ own |
| `GET /api/leaderboard` | — | ✅ top 5 | ✅ top 5 | ✅ top 5 |
| `GET /api/announcements` | — | ✅ published | ✅ **all, incl. drafts** | ✅ **all, incl. drafts** |
| `POST /api/announcements` | — | — | ✅ | ✅ |
| `PATCH /api/announcements/:id` | — | — | ✅ | ✅ |
| `DELETE /api/announcements/:id` | — | — | ✅ | ✅ |
| `GET /api/admin/overview` | — | — | ✅ | ✅ |
| `GET /api/admin/events` | — | — | ✅ | ✅ |
| `GET /api/admin/events/:id/attendance` (incl. RSVPs) | — | — | ✅ | ✅ |
| `POST /api/admin/events/:id/attendance` | — | — | ✅ not self | ✅ not self |
| `DELETE /api/admin/events/:id/attendance/:userId` | — | — | ✅ not self | ✅ not self |
| `GET /api/admin/members` | — | — | ✅ | ✅ |
| `GET /api/admin/activity` | — | — | ✅ | ✅ |
| `GET /api/admin/members/:id/uin` | — | — | — | ✅ |
| `PATCH /api/admin/members/:id/role` | — | — | — | ✅ |
| `POST /api/sync/calendar` | 🔑 secret | 🔑 secret | 🔑 secret | 🔑 secret |
| `GET /healthz`, `/healthz/db` | ✅ | ✅ | ✅ | ✅ |

**None of the above depends on a verified address.** Every row applies to a
member whose address is unverified exactly as it does to one whose is not.
`GET /api/auth/me` reports the claim so the app can prompt; nothing refuses on
it. `POST /api/auth/register` and the health endpoints are unauthenticated and
outside the question entirely.

**Signing in is not on this list.** The app exchanges an email and password
with Firebase directly and sends the resulting ID token to this API; there is
no login endpoint to grant or refuse. Registration *is* here, because the API
creates the account itself — that is what keeps the `@uic.edu` rule
enforceable (see below).

🔑 `POST /api/sync/calendar` ignores the session entirely. It is gated on the
`x-sync-secret` header matching `SYNC_SECRET`, so a signed-in officer without
the secret cannot trigger a sync, and a machine with the secret needs no
account. **If `SYNC_SECRET` is unset the endpoint is open** — deliberate for
local development, and never the case in production, where Terraform generates
the value and Cloud Scheduler sends it.

The health endpoints are public on purpose: the uptime check that watches the
service cannot authenticate. Note that `/healthz` is only reachable from
inside — Google's frontend reserves that exact path on `run.app` — so external
monitoring uses `/healthz/db`.

**Avatar objects are public to anyone with the URL.** They live in their own
bucket at unguessable paths (`users/<uid>/<random>.jpg`) and are served
directly by Cloud Storage, so no role check stands between a link and the
image. That is a deliberate trade for a small internal roster; nothing else
is stored in that bucket. The paths stay unguessable only because nobody
outside the API can list the bucket: `allUsers` holds
`roles/storage.legacyObjectReader`, which is `storage.objects.get` alone.
`roles/storage.objectViewer` would add `storage.objects.list` and with it
every member's id and picture, so don't swap it in.

## Rules that are not visible in the matrix

**Announcements have drafts.** An announcement with no `published_at` is hidden
from members and shown to officers with a Draft chip. A `published_at` in the
future is a scheduled post and stays hidden until it passes — that falls out of
the same `published_at <= now()` comparison rather than needing its own flag.

**Events have no draft state.** Every event is visible to every signed-in user
the moment it exists. An officer creating one is publishing it.

**A member's own check-in is first-person.** `POST /api/check-ins` always records
the caller — the user id comes from the session, never from the request body.
`GET /api/check-ins/me` returns only the caller's own rows.

**Officers can correct attendance, but not their own.** A board member can add a
check-in someone missed, once the event's check-in has opened, or remove a wrong
one. Neither works on the officer's own attendance, because it decides points and
benefits: another officer has to do it. Both are in Recent activity.

**RSVPs are first-person, and private to officers.** `PUT` and `DELETE` on
`/api/events/:id/rsvp` act on the caller alone — the member comes from the
session, never the body. A member sees only their own answer, on
`GET /api/events/:id`; no member-facing route says how many others are going or
who. The list, with whether each person then checked in, is on the officers'
attendance route. Both RSVPing and cancelling close when the event starts, so
the list officers plan from is not rewritten at the door.

**The leaderboard is the one place a member sees other members.**
`GET /api/leaderboard` returns the top five places by all-time check-in points
— officers included, and everyone tied for fifth — as a rank, a name, a
picture URL, and a total. That is the
whole of it: no id field, no email, no level, no majors, so nothing a member
can see there leads to a profile, and the home screen does not make rows
pressable. The picture URL is the one place an account id shows: avatars are
stored under `users/<id>/` in a public-read bucket. That is accepted — the id
is an opaque UUID, and no route a member can call takes one.
The route builds each entry by naming those four fields, so a column added to
its query later cannot reach members without someone deciding it should.
Members with no points do not appear.

**A member's own check-in needs a live event and a fresh code.** Beyond being signed in, the
scan must carry a token an officer minted in the last 60 seconds, and the event
must be running (from 30 minutes before it starts until it ends). One check-in
per member per event, enforced by a unique index.

**Officers can see attendance, and a roster.** The dashboard (`/api/admin/*`)
reports chapter-wide engagement, per-event attendance including who checked in,
and a member roster.

**The roster carries no demographics.** `users` stores gender from signup —
and, when that gender is *Other*, the member's own description of it in
`gender_self_described` — and neither is selected by any admin endpoint. They
are not engagement data, and putting them on a screen every officer can open is
a privacy cost with no analytical return. The roster is limited to name, profile
picture, email, school level, member ID, role, join date, and attendance counts.

The self-described value goes back to the member who wrote it and no one
else. It is in `PublicUser` so the edit-profile form can show it back to them,
which is safe only because `PublicUser` is returned for the caller's own row
alone (`/api/auth/register`, `/api/auth/me`, `/api/profile/*`). The admin
member routes build their own shape and do not select it. Nothing renders
gender outside that form.

`PATCH /api/profile` writes name, gender, school year, majors and SHPE member
ID, and nothing else: email, UIN and role are dropped from the body before the
update, so a member cannot change their own identity fields or level through it.
The member ID is written only when the body includes it, so a client that
leaves it out cannot erase a stored one; a blank value clears it.

**Majors are reported chapter-wide, never per member.** `GET /api/admin/overview`
answers "how many of us study Computer Science"; nothing answers "which of us
does". `users.majors` holds only values from the fixed list, which is what makes
the count meaningful and what future features — a mailing aimed at one
department, say — will select on. A major given in the member's own words lives
in `users.major_other`, is deliberately outside that list, and is never counted,
never targetable, and shown on no screen but the member's own profile.

The same holds for a self-described school year in `users.school_level_other`.
Both are in `PublicUser`, like `gender_self_described` — they are the
member's own answer on their own profile, and no admin endpoint selects them.

**The UIN is Top 8 only.** The university's student number is not in
`PublicUser` and not on the roster. It is served by
`GET /api/admin/members/:id/uin` alone, which carries `requireTop8` at the route
rather than relying on a caller to omit a field. That is deliberate: the roster
is `requireBoard`, and a Top 8 value inside a board-guarded payload would mean
the guard no longer describes what the route returns, and would survive a later
edit of that select list unnoticed.

Reading a UIN is not recorded in the audit log — `audit_log.action` covers
create, update and delete only. Noted in [TODO.md](TODO.md).

Age and sex at birth were collected until August 2026 and are now gone —
dropped from the schema, not merely hidden, at the Top 8's request.

**On the word "UIN".** Until September 2026 this document and the profile-data
plan said nothing user-visible may say "UIN". That rule was written when the
*SHPE membership number* was mislabelled as one, and it was a correction of a
wrong label rather than a decision never to collect the university's number.
Both are now collected, as separate fields: `member_id` is the SHPE number from
shpeconnect.org, `uin` is the nine-digit number on the UIC i-card. They look
alike, so the signup copy names the source of each.

Widening that is a deliberate decision, not a code change to make casually — if
the chapter has to report demographics to SHPE nationals, that belongs behind
its own view and its own entry here.

**Changes above member level are logged.** Every create, edit, and delete of an
event or announcement writes an `audit_log` row — who, what, which fields, and
when — as does every change to a member's level, and every check-in an officer
adds or removes. An edit records only the fields
it actually changed, the same per-field precision the calendar override rule
needs. Board members and the Top 8 read it as Recent activity on the dashboard.

The actor's email and the entity's name are **snapshotted** into the row rather
than joined at read time, so an entry still makes sense after the officer or the
thing they changed is gone — which is exactly when a log is worth having.

Not logged, deliberately: a member's own check-ins (already timestamped rows in
`check_ins`), the calendar sync (a machine, whose per-run stats land in
`sync_state`), and reads of any kind — including opening the roster or an
event's attendance. Logging
ordinary navigation would add steady write volume for little accountability
gain, and can be revisited if it is ever actually needed.

A failed audit write never fails the operation it describes. `recordAudit`
swallows and logs its own errors: an officer's edit succeeding but returning a
500 because the *log* insert failed would be the worse bug.

## Where each rule is enforced

Every rule above is enforced **on the server**. The app also hides controls
members cannot use, but that is presentation, not security: hiding a button
does not stop anyone calling the endpoint.

| Layer | What it does | File |
|---|---|---|
| `requireAuth` | Verifies the Firebase ID token, then **loads the member row on every request**. Records `email_verified` without acting on it. Every authenticated route | [`middleware/auth.ts`](../backend/src/middleware/auth.ts) |
| `requireBoard` | Board and above; mounted per-route after `requireAuth` | same |
| `requireTop8` | Top 8 only — currently just level changes | same |
| Route bodies | Draft visibility, first-person check-ins, check-in window, avatar ownership | `routes/*.ts` |
| App screens | Hides controls a level cannot use | `app/**` |

The row is re-read on every request rather than trusted from the token claims.
That is what makes demoting an officer or deleting an account take effect
immediately, instead of whenever their token happens to expire. Verified:
promoting a user in the database changes what the *same, unchanged* token can
do on the next request.

### Two token kinds, from two different issuers

A member's session is a **Firebase ID token**, signed by Google and verified
through the Admin SDK. A check-in QR code carries a **local HS256 token**
signed with `CHECKIN_TOKEN_SECRET` — a 60-second capability scoped to one
event, not an identity.

They cannot be confused for each other: neither verifier will accept a token
signed by the other issuer, so the separation is structural rather than
something the code has to enforce. The `kind: 'checkin'` claim checked in
[`backend/src/auth/tokens.ts`](../backend/src/auth/tokens.ts) survives from
when both kinds shared one secret; it is now a second line of defense rather
than the load-bearing one.

Rotating `CHECKIN_TOKEN_SECRET` invalidates QR codes in flight and nothing
else — members stay signed in, because their sessions are not signed with it.

## Changing someone's level

A **Top 8** changes levels from inside the app: Dashboard → View members → tap a
member → pick a level. Every change is written to the audit trail.

Two refusals are enforced on the server, not just hidden in the UI, because
nothing short of SQL could undo either:

- **You cannot change your own level.** The likely mis-tap, and the only route
  to the situation below.
- **The number of Top 8s can never reach zero.** Given the rule above this is
  currently unreachable through the API — the only way to remove the last Top 8
  would be for them to demote themselves. It stays as a guard in case
  self-demotion is ever allowed.

### The first Top 8 has to be made by hand

Nothing in the app can create the first one, because only a Top 8 can promote.
Until one exists, board members can run events and post announcements but nobody
can change levels.

Connect to Cloud SQL and do it directly — `gcloud sql connect shpe-pg
--user=shpe_api --database=shpe`, or Cloud SQL Studio in the console:

```sql
UPDATE users SET role = 2 WHERE email = 'someone@uic.edu';
```

It takes effect on that person's next request; they do not need to sign out,
because `requireAuth` re-reads the row rather than trusting the token.

For reference, the levels are `0` member, `1` board member, `2` top 8.

## Gaps

Known and deliberate, listed so nobody assumes otherwise:

- **The first Top 8 is still a SQL step.** Everything after it is in-app.
- **One level governs everything above member.** A board member who should only
  post announcements can also delete events. Splitting that needs real
  per-permission grants rather than an ordered level.
- **No account recovery.** No password reset, and no way to delete an account
  from inside the app.
