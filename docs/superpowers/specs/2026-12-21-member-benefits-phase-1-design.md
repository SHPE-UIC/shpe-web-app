# Design: Member Benefits, phase 1 (backend foundation)

Approved 2026-12-21. Part of issue #78, whose rules and decisions this follows. Where this document settles something the issue doesn't
cover, it's listed under [Calls made here](#calls-made-here).

## What this is for

Members unlock benefits by attending events, so that showing up regularly pays
off. Phase 1 builds the server side of that: what a semester is, how many events
each tier needs, which resources exist, what one member has unlocked, and a way
for officers to correct attendance now that a missed scan costs something.

Nothing a member can see changes in this phase. The screens are phase 2 (#76).

## Goals

- The server alone decides what a member has unlocked.
- A change to tier counts, semester dates or attendance applies on the next
  request, with nothing to recalculate.
- Officers can add a missed check-in and remove a wrong one, and every change is
  in Recent activity.
- With nothing set up yet, everything is locked rather than open.

## Not in this phase

- Any screen, and test data for the accessibility scan: phase 2, with the screens
- The rank badge and its leaderboard change: phase 2
- The Member Directory and its settings: phase 3
- Metrics on the dashboard: phase 4. Resource opens are counted from now on.
- C++ (#77), stricter QR check-in rules, and any change to how events are deleted

## Must not happen

- A member reads a locked resource's link by calling the API directly.
- A member's own record of which resources they opened is stored anywhere.
- An officer raises their own tier by adding their own check-ins.

## Approaches

**How a member's tier is worked out**

| Approach | Trade-off |
|---|---|
| **Count check-ins on each request (chosen)** | Always right, and nothing to keep in step. It reads one member's check-ins and the short list of semesters each time, which is small at chapter size. |
| Save each member's tier | Fast to read, but it goes stale whenever tier counts, semester dates, event dates or check-ins change, and when a new semester starts with nobody doing anything. |
| Stamp each check-in with its semester | Every edit to a semester or event date means re-stamping old check-ins. |

**What happens to check-ins when an event is deleted**

Keeping events that have check-ins was offered and turned down on 2026-12-21.
Deleting stays as it is; see [Known limits](#known-limits).

## Data

One migration per pull request that needs one. Dates of a semester are plain
calendar days in Chicago time (`America/Chicago`, the existing
`DEFAULT_TIME_ZONE`).

**`semesters`**

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `name` | text | 1 to 50 characters, e.g. "Spring 2026" |
| `starts_on` | date | First day, included |
| `ends_on` | date | Last day, included. Must be after `starts_on`. |
| `created_at` | timestamptz | |

Overlaps are refused by the database, not by checking first, so two officers
saving at once can't both get through. Drizzle can't express this constraint, so
it is added by hand to the generated migration:

```sql
ALTER TABLE "semesters" ADD CONSTRAINT "semesters_no_overlap"
  EXCLUDE USING gist (daterange("starts_on", "ends_on", '[]') WITH &&);
```

It needs no extension. Postgres reports a violation as `23P01`, which
`backend/src/db/errors.ts` learns to recognise the way it already does `23505`.

**`benefit_tiers`**

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | Gives audit entries something to point to |
| `tier` | integer, unique | 1, 2 or 3 |
| `events_required` | integer | |
| `updated_at` | timestamptz | |

The table starts empty. The first save creates all three rows.

**`benefit_resources`**

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `title` | text | 1 to 100 characters |
| `description` | text | Up to 500 characters, may be empty |
| `url` | text | A full `https` link, up to 2,000 characters |
| `category` | text | `Career`, `Academic` or `Network` |
| `tier` | integer | 1, 2 or 3 |
| `responsible_officer` | text | A role title, 1 to 100 characters |
| `active` | boolean | Defaults to true |
| `open_count` | integer | Defaults to 0 |
| `created_at`, `updated_at` | timestamptz | `updated_at` moves on edits, not on opens |

`AuditEntity` gains `check_in`, `semester`, `tier` and `resource`. The column is
plain text, so that needs no migration. The app's copy of the type
(`frontend/lib/adminStats.ts`) is widened to match.

## How a member's standing is worked out

A pure function in `backend/src/benefits/standing.ts`, in the style of
`leaderboard/rank.ts`: the queries only fetch rows, and the rules live where they
can be tested. It takes the semesters, the tier counts, the start times of the
events the member checked in to, and today's date.

1. Ignore semesters that haven't started.
2. **Current** is the started semester with the latest start date. **Previous** is
   the one before it, and **expired** is the one before that. During a break this
   gives the rule in the issue without a special case: the semester that just
   ended is still the latest to have started.
3. An event belongs to the semester whose days include its start date in Chicago.
   An event during a break belongs to none.
4. **Attended** is the number of check-ins in current and previous. An event worth
   0 points counts like any other.
5. **Tier** is the highest one whose count is at or below attended, or 0. If no
   semester has started or no tier counts are saved, it is 0.
6. **Dropped:** if previous and expired together would reach a higher tier than
   the member has now, the drop came from old events expiring, and the expired
   semester's name is returned so the app can say why. Both sides use today's tier
   counts, so raising a count never shows this message.

## Routes

Officer routes sit under `/api/admin`, which already requires a board member or
above. `/api/benefits` requires sign-in. Every response names its fields one by
one, like the leaderboard does.

### Members

| Route | Does |
|---|---|
| `GET /api/benefits` | The caller's own standing, and every active resource |
| `POST /api/benefits/resources/:id/open` | Returns the link and counts the open |

```json
{
  "attended": 4,
  "tier": 2,
  "semesters": { "current": "Fall 2026", "previous": "Spring 2026" },
  "tiers": [
    { "tier": 1, "eventsRequired": 1 },
    { "tier": 2, "eventsRequired": 3 },
    { "tier": 3, "eventsRequired": 5 }
  ],
  "next": { "tier": 3, "eventsNeeded": 1 },
  "expiredSemester": null,
  "resources": [
    {
      "id": "…",
      "title": "Resume Review",
      "description": "…",
      "category": "Career",
      "tier": 3,
      "responsibleOfficer": "Professional Development Chair",
      "updatedAt": "2026-12-21T18:00:00.000Z",
      "unlocked": false,
      "eventsNeeded": 1
    }
  ]
}
```

- The counts above are examples. The real ones are still to be decided.
- The list never includes links, even for unlocked resources. The open route is
  the only way for a member to get one.
- `semesters.current` and `semesters.previous` are null when there is none.
  `tiers` is empty until counts are saved. `next` is null at the top tier and
  before tier counts are saved. A resource's `eventsNeeded` is 0 when unlocked and
  null before tier counts are saved.
- Resources are ordered by tier, then title.
- Opening a locked resource is refused with 403 `benefit_locked`, for officers
  too. An inactive or unknown one is 404.
- The link and the count come from one `UPDATE … RETURNING`, so simultaneous
  opens are all counted.

### Officers: attendance

| Route | Does |
|---|---|
| `POST /api/admin/events/:id/attendance` | Adds a check-in for `{ "userId": "…" }` |
| `DELETE /api/admin/events/:id/attendance/:userId` | Removes one |

- Adding is refused before the event's check-in opens (400 `checkin_too_early`,
  as for a scan). There is no closing time, because a fix usually comes later.
- The check-in earns the event's points as they are at that moment, as a scan does.
- Adding a second one is 409 `already_checked_in`. An unknown event or member, or
  removing a check-in that isn't there, is 404.
- Either action on yourself is 403 `cannot_change_own_attendance`.
- The activity entry reads "check-in for Ana Lopez at Welcome Social".

### Officers: benefits

| Route | Does |
|---|---|
| `GET /api/admin/benefits/tiers` | The saved counts |
| `PUT /api/admin/benefits/tiers` | Saves all three: `{ "eventsRequired": [1, 3, 5] }` |
| `GET /api/admin/benefits/semesters` | Every semester, newest first |
| `POST /api/admin/benefits/semesters` | Adds one |
| `PATCH /api/admin/benefits/semesters/:id` | Changes its name or dates |
| `DELETE /api/admin/benefits/semesters/:id` | Removes one |
| `GET /api/admin/benefits/resources` | Every resource, with link, active state and open count |
| `POST /api/admin/benefits/resources` | Adds one |
| `PATCH /api/admin/benefits/resources/:id` | Edits, activates or deactivates one |

- Tier counts must be three whole numbers from 1 to 1,000, each higher than the
  one before. They are saved together in one statement, so a half-saved set can't
  exist. Only the tiers that changed get an activity entry, e.g. "Tier 2, events:
  2 to 3".
- Overlapping semesters are 409 `semester_overlap`. A date that isn't a real
  `YYYY-MM-DD` day, or an end that isn't after the start, is 400.
- Resources have no delete. Deactivating one hides it and keeps its count.

## Calls made here

The issue doesn't settle these.

1. With no tier counts saved, everything is locked, as when there are no semesters.
2. Officers can't add or remove their own check-ins. Another officer has to. They
   can still scan a QR code like anyone else.
3. An added check-in earns points, so it also moves the leaderboard.
4. Officers can delete a semester. Without that, one added by mistake would keep
   counting as current or previous.
5. Opens are one running total per resource. That stores nothing about members, but
   the total can't be split by semester later.
6. Resource links must be `https`.
7. Members see a resource's responsible officer, so they know who to ask. It is a
   role title, not a person.
8. The Member Directory isn't in the resource list. It becomes a card when it
   exists, in phase 3, so "6 of 8 unlocked" counts active resources until then.

## Known limits

- **Deleting an event deletes its check-ins**, whether it is deleted in the app or
  in Google Calendar, where the sync copies the deletion. Members who attended lose
  that event toward their tier, and officers can't add it back because the event is
  gone. The delete warning in the app doesn't mention this. Accepted on 2026-12-21.
- **On the first day of a new semester, the oldest one stops counting**, so some
  members drop a tier that day. That is the issue's rule working as written.
- **A check-in added late can lose a leaderboard tie**, because ties go to whoever
  reached the total first.

## Tests

- `standing.ts`: each rule above, including a break, only one semester, none
  started, no tier counts, a 0-point event, an event just before and just after
  midnight in Chicago on a boundary, one spanning two semesters, and a drop caused
  by expiry but not one caused by raised counts.
- Every route, in the existing style with a mocked database: signed out is refused,
  a member is refused on officer routes, a board member and a Top 8 are allowed,
  each validation rule, and the activity entry.
- Locked, inactive and unknown resources never return a link, and the list response
  contains no `url`.
- The overlap constraint can't be tested with a mocked database. CI already applies
  every migration to a real Postgres in the `a11y` job, which proves it applies.
  Overlapping, touching and separate ranges are checked by hand against a local
  Postgres before the pull request, with the result in its description.

## Delivery

Three pull requests, each from `main` and each needing two approvals. Merging
deploys to the live app. That is safe here, because no screen calls the new routes
and with no semesters or tier counts nothing unlocks.

1. **Attendance fixes.** Needs no migration and is useful without benefits.
2. **Semesters and tiers**, with `GET /api/benefits` returning the member's standing.
3. **Resources**, added to that response, and the open route.

Each one updates `docs/PERMISSIONS.md` for the routes it adds, so that document is
never wrong about who can do what. The first also corrects its statements that
nobody can check someone else in and that check-ins are never logged. The README
and the database diagram wait for phase 4, as decided.

Phase 1 is done when all three are merged and these criteria in #78 pass: tier
eligibility, server-side authorization except the directory, and officer
permissions except hiding a directory profile.

## Left to the builder

- File layout inside `backend/src/benefits/` and `routes/`, and error wording
- How validation helpers are shared with `validation.ts`

For phase 2: a browser may block a new tab opened after waiting for the open
route's answer. Open the tab on tap, then send it to the link.
