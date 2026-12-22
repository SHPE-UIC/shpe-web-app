# Member Benefits Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The API can work out what each member has unlocked from the events they attended, hand out resource links accordingly, and let officers correct attendance.

**Architecture:** A pure function turns a member's check-ins, the semesters and the tier counts into their standing on every request; nothing about a member's tier is stored. Three new tables hold the settings. Officer routes hang off the existing `/api/admin` router, so they inherit its guard.

**Tech Stack:** TypeScript (strict), Express 5, Drizzle ORM 0.45, PostgreSQL 17, Vitest 3. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-21-member-benefits-phase-1-design.md`

## Global Constraints

- Three pull requests from `main`, merged in order: Tasks 1–2, Tasks 3–6, Tasks 7–8. Each needs two approvals, and merging deploys to production.
- Branches: `feature/attendance-fixes`, `feature/benefit-tiers`, `feature/benefit-resources`. `CONTRIBUTING.md` asks for `<type>/SCRUM-<number>`; use the ticket number instead if there is one.
- Semester days are Chicago days: use `DEFAULT_TIME_ZONE` from `backend/src/calendar/eventMapping.ts`.
- Every response names its fields one by one. Never spread a row into a response.
- `recordAudit` is awaited, and never called with `void`.
- Route files go directly in `backend/src/routes/`. `audit.test.ts` scans that folder and not its subfolders.
- Await queries one after another, not with `Promise.all`: the pool has 5 connections for the whole instance.
- Errors use the helpers in `backend/src/middleware/errors.ts`, with the codes given here.
- Test first, and watch it fail because the feature is missing. Comments say why, not what.
- Commit subjects are imperative and capitalised, with no trailing period or ticket prefix.
- "All checks" means `npm run typecheck && npm test`, plus `cd frontend && npm test && npx tsc --noEmit && npx expo lint` when a frontend file changed.

## Review Focus

1. **An officer's own ID sent in capitals.** Postgres treats it as the same ID, but `===` doesn't, so "not on yourself" rules could be skipped. Expected: still refused. (Tasks 1 and 2)
2. **An officer adds a check-in just as the member scans.** Expected: 409 for the loser, never a 500 or two rows. (Task 2)
3. **Saving a form with nothing changed.** Expected: 200, and no entry in Recent activity. (Tasks 5 and 7)
4. **Editing only one semester date so it crosses the stored other one.** Expected: 400, checked against the stored date. (Task 5)
5. **A resource deactivated between a member loading the list and tapping it.** Expected: 404, no link and no count. (Task 8)

## Files

| File | Responsibility |
|---|---|
| `backend/src/routes/params.ts` (new) | Reading a UUID from a route |
| `backend/src/routes/admin.ts` | Adds the two attendance routes; mounts the benefits router |
| `backend/src/benefits/standing.ts` (new) | The rules: semesters, tiers, what a member has. No database. |
| `backend/src/benefits/validation.ts` (new) | Checking what officers send |
| `backend/src/benefits/load.ts` (new) | Fetching the rows `standing.ts` needs |
| `backend/src/routes/adminBenefits.ts` (new) | Officer routes for tiers, semesters and resources |
| `backend/src/routes/benefits.ts` (new) | The two member routes |
| `backend/src/db/schema.ts`, `drizzle/` | Three tables, two migrations |
| `backend/src/db/errors.ts` | Recognises an overlap refused by Postgres |
| `frontend/lib/adminStats.ts` | The app's copy of the audit entity type |

---

## Pull request 1: attendance fixes

### Task 1: Fix two faults in code the new routes reuse

`routeId` compares IDs with case intact, and the "check-in opens at" message prints the server's time zone, which is UTC on Cloud Run: a 5:30 PM event reads 11:30 PM.

**Files:**
- Create: `backend/src/routes/params.ts`
- Modify: `backend/src/routes/admin.ts`, `backend/src/checkin/window.ts`
- Test: `backend/src/routes/admin.test.ts`, `backend/src/checkin/window.test.ts`

**Interfaces:**
- Produces: `isUuid(value: unknown): value is string`
- Produces: `uuidParam(req: { params: Record<string, string | string[]> }, name: string, message: string, code: string): string`. Returns the ID **in lower case**, or throws 404 with that message and code.

- [ ] **Step 1: Write the failing tests**

In `admin.test.ts`, inside `describe('PATCH /api/admin/members/:id/role')`. The existing `TOP8.id` is all digits, so give this test an officer whose ID has letters:

```ts
/** Postgres matches a uuid in any case, so the comparison has to as well. */
it('refuses to change your own level when the id is in capitals', async () => {
  const self = { ...TOP8, id: 'abcdef11-1111-4111-8111-111111111111' };
  dbState.rows = [[self], [self]];

  const res = await setRole(self.id.toUpperCase(), ROLE.MEMBER);
  const body = (await res.json()) as { error?: { code?: string } };

  expect(res.status).toBe(403);
  expect(body.error?.code).toBe('cannot_change_own_role');
  expect(dbState.updateValues).toHaveLength(0);
});
```

In `window.test.ts`, inside `describe('describeClosedWindow')`:

```ts
it('gives times in Chicago, whatever zone the server runs in', () => {
  const window = at('2026-09-05T22:00:00.000Z');
  // 22:30 UTC, 5:30 PM in Chicago.
  if (!window.open) expect(describeClosedWindow(window)).toContain('5:30');
  expect(window.open).toBe(false);
});
```

- [ ] **Step 2: Run them and see both fail**

Run in PowerShell: `$env:TZ='UTC'; npx vitest run backend/src/routes/admin.test.ts backend/src/checkin/window.test.ts; Remove-Item Env:TZ`

`TZ=UTC` matters: on a computer already set to Chicago time the second test passes without the fix.
Expected: two failures, 200 instead of 403 and `10:30` instead of `5:30`.

- [ ] **Step 3: Implement**

Create `params.ts` with the two functions, using the `UUID` pattern now in `admin.ts`. In `admin.ts`, delete that pattern and make `routeId(req)` return `uuidParam(req, 'id', 'Not found', 'not_found')`. In `window.ts`, pass `timeZone: DEFAULT_TIME_ZONE` to `toLocaleString`. Leave the copies in `events.ts` and `announcements.ts` alone; they compare no IDs.

- [ ] **Step 4: Run all checks.** Expected: everything passes.

- [ ] **Step 5: Commit** as `Compare member ids in any case and show check-in times in Chicago`

### Task 2: Let officers add and remove a check-in

**Files:**
- Modify: `backend/src/routes/admin.ts`, `backend/src/db/schema.ts` (`AuditEntity`), `frontend/lib/adminStats.ts` (`ActivityEntry['entity']`), `docs/PERMISSIONS.md`
- Test: Create `backend/src/routes/admin.checkIns.test.ts`

**Interfaces:**
- Consumes: `isUuid`, `uuidParam` (Task 1); `checkinWindow`, `describeClosedWindow`; `isUniqueViolation`
- Produces: `POST /api/admin/events/:id/attendance` and `DELETE /api/admin/events/:id/attendance/:userId`
- Produces: `'check_in'` in `AuditEntity` and in the app's copy

- [ ] **Step 1: Write the failing tests**

Follow `admin.test.ts` for the server, the mocked `verifyIdToken` and the mocked `recordAudit`. The database mock answers selects by table, as `rsvp.test.ts` does, and records inserts and deletes. Signed in as a board member unless the test says otherwise.

| Test | Asserts |
|---|---|
| `adds a check-in worth the event's points` | 201; inserted `{ userId, eventId, points: 5 }` for an event worth 5; body is exactly `{ checkIn: { userId, name, points: 5, checkedInAt } }` |
| `adds one after the event has ended` | 201 for an event that ended yesterday |
| `refuses before check-in opens` | 400 `checkin_too_early` for an event starting in 2 hours; nothing inserted |
| `reports a member who is already checked in` | insert rejects with `{ code: '23505' }`; 409 `already_checked_in` |
| `refuses your own attendance` | POST and DELETE: 403 `cannot_change_own_attendance`; nothing written |
| `refuses your own attendance when the id is in capitals` | the same, with an ID containing letters, upper-cased |
| `refuses a user id that is not a uuid` | POST with `{}` and with `{ userId: 'x' }`: 400 `user_id_invalid` |
| `reports an unknown event or member` | 404 `event_not_found`; 404 `member_not_found` |
| `removes a check-in` | 204; one delete |
| `reports a check-in that is not there` | delete returns no rows: 404 `check_in_not_found`; no activity entry |
| `records both in the activity log` | `recordAudit` called with `action: 'create'`, then `'delete'`; `entity: 'check_in'`, `entityId` the check-in's ID, `entityLabel: 'check-in for Ana Lopez at Welcome Social'` |
| `refuses members and signed-out callers` | both routes: 403 `not_board`; 401 |

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run backend/src/routes/admin.checkIns.test.ts`
Expected: FAIL with 404s, because the routes don't exist.

- [ ] **Step 3: Implement both routes beside `GET /events/:id/attendance`**

Check in this order: IDs, own attendance, event, member, then (adding only) the window. Refuse only `reason === 'too_early'`; `too_late` is allowed. Let the unique index catch a duplicate instead of checking first, as `checkIns.ts` does.

- [ ] **Step 4: Update `docs/PERMISSIONS.md`**

Add to the matrix, below the attendance row:

```markdown
| `POST /api/admin/events/:id/attendance` | — | — | ✅ not self | ✅ not self |
| `DELETE /api/admin/events/:id/attendance/:userId` | — | — | ✅ not self | ✅ not self |
```

Replace the paragraph beginning "**Check-ins are first-person only.**" with:

```markdown
**A member's own check-in is first-person.** `POST /api/check-ins` always records
the caller — the user id comes from the session, never from the request body.
`GET /api/check-ins/me` returns only the caller's own rows.

**Officers can correct attendance, but not their own.** A board member can add a
check-in someone missed, once the event's check-in has opened, or remove a wrong
one. Neither works on the officer's own attendance, because it decides points and
benefits: another officer has to do it. Both are in Recent activity.
```

In "Changes above member level are logged", add officer attendance changes to what is logged. In "Not logged, deliberately", change "member check-ins" to "a member's own check-ins".

- [ ] **Step 5: Run all checks**, including the frontend ones. Expected: everything passes.

- [ ] **Step 6: Commit** as `Let officers add and remove check-ins`

- [ ] **Step 7: Open pull request 1** with the repository's template, once the user agrees to push. Mention the two fixes from Task 1, because reviewers won't expect them.

---

## Pull request 2: semesters and tiers

Branch from `main` after pull request 1 merges.

### Task 3: Work out a member's standing

**Files:**
- Create: `backend/src/benefits/standing.ts`
- Test: `backend/src/benefits/standing.test.ts`

**Interfaces:**
- Produces:

```ts
export type Semester = { name: string; startsOn: string; endsOn: string }; // 'YYYY-MM-DD', both included
export type TierCount = { tier: number; eventsRequired: number };
export type Standing = {
  attended: number;
  tier: number; // 0 when none
  current: string | null;
  previous: string | null;
  next: { tier: number; eventsNeeded: number } | null;
  expiredSemester: string | null;
};
export function chicagoDate(at: Date): string;
export function standingFor(input: {
  semesters: Semester[]; // any order
  tiers: TierCount[]; // any order, empty until officers save them
  attendedAt: Date[]; // start time of each event the member checked in to
  now: Date;
}): Standing;
/** 0 once unlocked, null before tier counts are saved. */
export function eventsNeededFor(tier: number, attended: number, tiers: TierCount[]): number | null;
```

- [ ] **Step 1: Write the failing tests**

Shared setup: Fall 2025 `2025-08-25`–`2025-12-12`, Spring 2026 `2026-01-12`–`2026-05-08`, Fall 2026 `2026-08-24`–`2026-12-11`; tiers 1, 3 and 5. `now` is 1 October 2026 unless given. Chicago is UTC-5 in May and UTC-6 in January.

| Test | Given | Expect |
|---|---|---|
| `counts the current and previous semester` | 2 Fall 2026, 1 Spring 2026, 4 Fall 2025 | attended 3, tier 2, current `Fall 2026`, previous `Spring 2026` |
| `reaches a tier exactly at its count` | 2, 3, 4 and 5 events | tiers 1, 2, 2, 3 |
| `says what the next tier needs` | 3 events; 5 events | `{ tier: 3, eventsNeeded: 2 }`; null |
| `handles a member who has never checked in` | none | attended 0, tier 0, next `{ tier: 1, eventsNeeded: 1 }` |
| `keeps the ended semester current during a break` | now 20 December 2026 | current `Fall 2026`, previous `Spring 2026` |
| `ignores a semester that has not started` | now 1 June 2026 | current `Spring 2026`, previous `Fall 2025` |
| `does not count an event held during a break` | 1 event on 1 July 2026 | attended 0 |
| `works with only one semester` | only Fall 2026, 1 event in it | attended 1, previous null |
| `gives no tier when no semester has started` | now 1 January 2025; and `semesters: []` | attended 0, tier 0, current null |
| `gives no tier before counts are saved` | `tiers: []`, 5 events | attended 5, tier 0, next null |
| `goes by the Chicago day at a boundary` | `2026-05-09T04:59:00Z`, `2026-05-09T05:00:00Z` | the first is 8 May and counts; the second is 9 May and doesn't |
| `starts a semester at midnight in Chicago` | now `2026-01-12T05:59:00Z`, then `06:00:00Z` | current `Fall 2025`, then `Spring 2026` |
| `names the semester behind a dropped tier` | 3 Fall 2025, 1 Fall 2026 | tier 1, expiredSemester `Fall 2025` |
| `says nothing when the tier did not drop` | 1 Fall 2025, 3 Fall 2026 | expiredSemester null |
| `does not blame expiry for a raised count` | 3 Spring 2026; tiers 1, 4, 6 | tier 1, expiredSemester null |
| `works out what one resource still needs` | `eventsNeededFor(3, 4, tiers)`, `(1, 4, tiers)`, `(1, 4, [])` | 1, 0, null |

A 0-point event and an event spanning two semesters need no case of their own here: the input is start times only, so neither points nor end times can matter.

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run backend/src/benefits/standing.test.ts`
Expected: FAIL, the module doesn't exist.

- [ ] **Step 3: Implement**

`chicagoDate` is `at.toLocaleDateString('en-CA', { timeZone: DEFAULT_TIME_ZONE })`, which gives `YYYY-MM-DD`, so days compare as plain strings. Sort started semesters newest first; the first three are current, previous and expired. The drop rule compares the tier for previous plus expired with the tier for current plus previous.

- [ ] **Step 4: Run the test.** Expected: PASS.

- [ ] **Step 5: Commit** as `Work out a member's benefit tier from their attendance`

### Task 4: Add the semester and tier tables

**Files:**
- Modify: `backend/src/db/schema.ts`, `backend/src/db/errors.ts`
- Create: the generated `drizzle/0011_add_semesters_and_tiers.sql` and its snapshot
- Test: `backend/src/db/errors.test.ts`; create `backend/src/db/semesters.test.ts`

**Interfaces:**
- Produces: tables `semesters` and `benefitTiers`, types `SemesterRow` and `BenefitTierRow`. Columns are as in the spec's Data section, in camelCase: `startsOn`, `endsOn`, `eventsRequired`, `updatedAt`.
- Produces: `isExclusionViolation(err: unknown): boolean`
- Produces: `'semester' | 'tier'` in `AuditEntity` and in the app's copy

- [ ] **Step 1: Write the failing tests**

In `errors.test.ts`: `isExclusionViolation` is true for code `23P01` bare and wrapped three deep, false for `23505`, a plain error and null. `isUniqueViolation` is false for `23P01`.

In `semesters.test.ts`, because a mocked database can't show either guarantee:

```ts
it('has one row per tier', () => {
  const tier = getTableConfig(benefitTiers).columns.find((column) => column.name === 'tier');
  expect(tier?.isUnique).toBe(true);
});

/** Added by hand, since Drizzle cannot express it: a regenerated migration would lose it. */
it('has Postgres refuse overlapping semesters', () => {
  const folder = new URL('../../../drizzle/', import.meta.url);
  const sql = readdirSync(folder)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => readFileSync(new URL(file, folder), 'utf8'))
    .join('\n');
  expect(sql).toMatch(/"semesters_no_overlap"\s+EXCLUDE USING gist/);
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run backend/src/db`
Expected: FAIL, nothing exported yet.

- [ ] **Step 3: Implement**

Have `findUniqueViolation` take the code to look for, and use it for both checks. Add the tables; `date()` columns come back as strings. Then run `npm run db:generate -- --name add_semesters_and_tiers` and append this to the generated SQL file:

```sql
--> statement-breakpoint
-- Added by hand: Drizzle cannot express an exclusion constraint. Checking for an
-- overlap first would let two officers saving at once both get through.
ALTER TABLE "semesters" ADD CONSTRAINT "semesters_no_overlap" EXCLUDE USING gist (daterange("starts_on", "ends_on", '[]') WITH &&);
```

`CONTRIBUTING.md` says never to hand-write a migration. This adds to a generated one, as `0002_add_role.sql` did, and the pull request has to say so.

- [ ] **Step 4: Check it against a real Postgres**

Start Docker Desktop and the README's `shpe-pg` container, then run `npm run db:migrate` with `DATABASE_URL=postgresql://shpe:devpass@localhost:55432/shpe`. Expected: `Migrations applied.` Run these one at a time with `docker exec -it shpe-pg psql -U shpe -d shpe`:

```sql
INSERT INTO semesters (name, starts_on, ends_on) VALUES ('A', '2030-01-10', '2030-05-10'); -- INSERT 0 1
INSERT INTO semesters (name, starts_on, ends_on) VALUES ('B', '2030-05-11', '2030-08-01'); -- INSERT 0 1 (next day)
INSERT INTO semesters (name, starts_on, ends_on) VALUES ('C', '2030-05-10', '2030-05-10'); -- ERROR semesters_no_overlap
DELETE FROM semesters WHERE name IN ('A', 'B');
```

Keep the output for the pull request description.

- [ ] **Step 5: Run all checks**, including the frontend ones. Expected: everything passes.

- [ ] **Step 6: Commit** as `Add tables for semesters and benefit tiers`

### Task 5: Officer routes for tiers and semesters

**Files:**
- Create: `backend/src/benefits/validation.ts`, `backend/src/routes/adminBenefits.ts`
- Modify: `backend/src/routes/admin.ts` (`adminRoutes.use('/benefits', adminBenefitRoutes)`, after its guard)
- Test: `backend/src/benefits/validation.test.ts`, `backend/src/routes/adminBenefits.test.ts`

**Interfaces:**
- Consumes: `uuidParam`, `isExclusionViolation`, `semesters`, `benefitTiers`
- Produces: `adminBenefitRoutes: Router`
- Produces: `parseTierCounts(body: unknown): [number, number, number]`
- Produces: `type SemesterInput = { name: string; startsOn: string; endsOn: string }` and `parseSemester(body: unknown, existing?: SemesterInput): SemesterInput`. With `existing`, a key missing from the body keeps the stored value, and the rules apply to the result.
- Produces: `changedKeys<T extends object>(before: T, after: T): (keyof T)[]`

Responses, with timestamps as ISO strings:
- Tiers: `{ tiers: [{ tier, eventsRequired, updatedAt }] }`, lowest first, from GET and PUT
- Semesters: `{ semesters: [{ id, name, startsOn, endsOn }] }`, newest first; `{ semester: {…} }` from POST (201) and PATCH; DELETE is 204

- [ ] **Step 1: Write the failing validation tests**

| Input | Expect |
|---|---|
| tier counts `[1, 3, 5]` and `[1, 2, 1000]` | returned as they are |
| `[0, 1, 2]`, `[1, 1, 2]`, `[3, 2, 1]`, `[1, 2.5, 4]`, `['1', '2', '3']`, `[1, 2]`, `[1, 2, 3, 4]`, `[1, 2, 1001]`, missing | 400 `tiers_invalid` |
| semester with a padded name | trimmed |
| name blank; name of 51 characters | `name_required`; `name_too_long` |
| dates `2027-02-30`, `2027-13-01`, `1/12/2027`, missing | `date_invalid` |
| end equal to start; end before start | `ends_before_starts` |
| only `{ endsOn: '2026-01-01' }`, with a stored start of `2026-01-12` | `ends_before_starts` |
| only `{ name: 'Spring' }`, with stored dates | stored dates kept |

`2027-02-30` needs its own check: JavaScript reads it as 2 March, so confirm the parsed date prints back the same text.

- [ ] **Step 2: Write the failing route tests**

| Test | Asserts |
|---|---|
| `creates all three tiers on the first save` | 200; three `create` entries labelled `Tier 1`, `Tier 2`, `Tier 3` |
| `records only the tiers that changed` | stored 1, 2, 5 and saving 1, 3, 5: one `update` entry, `Tier 2`, `changedFields: ['events: 2 to 3']` |
| `records nothing when nothing changed` | tiers and a semester saved as they were: 200, no entry, no semester update |
| `adds, edits and removes a semester` | 201, 200, 204; entries labelled `semester Spring 2027`; the edit lists only the changed keys |
| `refuses an overlapping semester` | insert and update each reject with `{ code: '23P01' }`: 409 `semester_overlap` |
| `reports an unknown semester` | PATCH and DELETE: 404 `semester_not_found` |
| `lets a board member and a Top 8 in, and nobody else` | every route: 200s for both; member 403 `not_board`; signed out 401 |

- [ ] **Step 3: Run and see them fail**

Run: `npx vitest run backend/src/benefits backend/src/routes/adminBenefits.test.ts`
Expected: FAIL, the modules don't exist.

- [ ] **Step 4: Implement**

Save tiers with one `insert(...).values([three rows]).onConflictDoUpdate(...)` on `tier`, taking the new count from `excluded.events_required`. Read the old counts first, for the activity entries.

- [ ] **Step 5: Run all checks.** Expected: everything passes.

- [ ] **Step 6: Commit** as `Let officers set semesters and tier event counts`

### Task 6: Tell a member where they stand

**Files:**
- Create: `backend/src/benefits/load.ts`, `backend/src/routes/benefits.ts`
- Modify: `backend/src/app.ts` (mount at `/api/benefits`), `docs/PERMISSIONS.md`
- Test: `backend/src/routes/benefits.test.ts`

**Interfaces:**
- Consumes: `standingFor`, `Standing`, `TierCount`
- Produces: `loadStanding(userId: string): Promise<{ standing: Standing; tiers: TierCount[] }>`, tiers lowest first
- Produces: `benefitRoutes: Router`

- [ ] **Step 1: Write the failing tests**

- `returns exactly the member's standing`: with 4 attended events and tiers 1, 3 and 5, the body equals the spec's example without `resources`: keys `attended`, `tier`, `semesters` (`current`, `previous`), `tiers` (`tier`, `eventsRequired`), `next` and `expiredSemester`. Use dates relative to now, because the route uses the real clock.
- `answers before officers have set anything up`: with no rows at all, 200 and `{ attended: 0, tier: 0, semesters: { current: null, previous: null }, tiers: [], next: null, expiredSemester: null }`.
- `asks only for the caller's own check-ins`: the condition given to the check-ins query contains the signed-in member's ID, and `?userId=` in the URL changes nothing.
- `refuses a signed-out request`: 401.

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run backend/src/routes/benefits.test.ts`
Expected: FAIL with 404s.

- [ ] **Step 3: Implement.** `loadStanding` makes three queries: semesters, tiers, and `events.startsAt` for the member's check-ins joined to their events.

- [ ] **Step 4: Update `docs/PERMISSIONS.md`**

Matrix rows: `GET /api/benefits` is `✅ own` for all three levels. `GET` and `PUT /api/admin/benefits/tiers`, `GET` and `POST /api/admin/benefits/semesters`, and `PATCH` and `DELETE /api/admin/benefits/semesters/:id` are board and above. Add semesters and tier counts to the list of logged changes, and this rule:

```markdown
**Benefits follow attendance, for officers too.** A member's tier is worked out on
each request from their check-ins in the current and previous semester, and is not
stored. Until officers set semesters and tier counts, everything is locked.
```

- [ ] **Step 5: Run all checks.** Expected: everything passes.

- [ ] **Step 6: Commit** as `Tell members which benefit tier they have reached`

- [ ] **Step 7: Open pull request 2**, once the user agrees to push. Include the Postgres output from Task 4 and the note about the hand-added constraint.

---

## Pull request 3: resources

Branch from `main` after pull request 2 merges.

### Task 7: Let officers manage resources

**Files:**
- Modify: `backend/src/db/schema.ts`, `backend/src/benefits/validation.ts`, `backend/src/routes/adminBenefits.ts`, `frontend/lib/adminStats.ts`
- Create: the generated `drizzle/0012_add_benefit_resources.sql` and its snapshot
- Test: `backend/src/benefits/validation.test.ts`, `backend/src/routes/adminBenefits.test.ts`

**Interfaces:**
- Consumes: `changedKeys`, `uuidParam`
- Produces: table `benefitResources`, columns as in the spec; `BENEFIT_CATEGORIES = ['Career', 'Academic', 'Network'] as const`
- Produces: `'resource'` in `AuditEntity` and in the app's copy
- Produces: `type ResourceInput = { title: string; description: string; url: string; category: BenefitCategory; tier: number; responsibleOfficer: string; active: boolean }` and `parseResource(body: unknown, existing?: ResourceInput): ResourceInput`

Officer responses use `{ resources: […] }` and `{ resource: {…} }`. Each resource has `id`, every `ResourceInput` field, `openCount`, `createdAt` and `updatedAt`.

- [ ] **Step 1: Write the failing validation tests**

| Input | Expect |
|---|---|
| a complete resource without `active` or `description` | `active: true`, `description: ''` |
| title blank; 101 characters | `title_required`; `title_too_long` |
| description of 501 characters | `description_too_long` |
| url `http://x.org`, `javascript:alert(1)`, `x.org`, missing, over 2,000 characters | `url_invalid` |
| category `career`, missing | `category_invalid` |
| tier 0, 4, `'1'`, missing | `tier_invalid` |
| responsible officer blank; 101 characters | `responsible_officer_required`; `responsible_officer_too_long` |
| active `'false'` | `active_invalid` |
| only `{ active: false }`, with a stored resource | everything else kept |

- [ ] **Step 2: Write the failing route tests**

| Test | Asserts |
|---|---|
| `adds a resource` | 201; a `create` entry with the title as its label |
| `edits a resource` | 200; `updatedAt` is set; the entry lists only the changed keys |
| `records switching a resource off and on` | `changedFields` is `['deactivated']`, then `['activated']` |
| `records nothing when nothing changed` | 200; no update; no entry |
| `ignores an open count in the body` | `openCount: 999` never reaches the insert or update |
| `lists inactive resources too, with links and counts` | both present, tier order and then title |
| `reports an unknown resource` | 404 `resource_not_found` |
| `lets a board member and a Top 8 in, and nobody else` | as in Task 5 |

- [ ] **Step 3: Run and see them fail**

Run: `npx vitest run backend/src/benefits backend/src/routes/adminBenefits.test.ts`

- [ ] **Step 4: Implement**, then run `npm run db:generate -- --name add_benefit_resources`. Set `updatedAt` in the PATCH handler, not with Drizzle's `$onUpdate`, which would also move it whenever a link is opened. Apply the migration to the local Postgres. Expected: `Migrations applied.`

- [ ] **Step 5: Run all checks**, including the frontend ones. Expected: everything passes.

- [ ] **Step 6: Commit** as `Let officers manage benefit resources`

### Task 8: Show members their resources, and open the unlocked ones

**Files:**
- Modify: `backend/src/routes/benefits.ts`, `docs/PERMISSIONS.md`
- Test: `backend/src/routes/benefits.test.ts`

**Interfaces:**
- Consumes: `loadStanding`, `eventsNeededFor`, `benefitResources`, `uuidParam`
- Produces: `resources` in `GET /api/benefits`; `POST /api/benefits/resources/:id/open`, which returns `{ url: string }`

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `lists resources with what each still needs` | keys are exactly `id`, `title`, `description`, `category`, `tier`, `responsibleOfficer`, `updatedAt`, `unlocked`, `eventsNeeded` |
| `never sends a link in the list` | the response text doesn't contain the stored URL, for locked and unlocked resources |
| `locks everything before tier counts are saved` | `unlocked: false`, `eventsNeeded: null` |
| `opens an unlocked resource and counts it` | 200, `{ url }`; the update sets `openCount` only |
| `refuses a locked resource` | 403 `benefit_locked`, message `Attend 1 more event to unlock this.`; nothing updated; the URL isn't in the response |
| `says how many events in the plural` | `Attend 2 more events to unlock this.` |
| `refuses a locked resource to a Top 8 as well` | 403 `benefit_locked` |
| `says benefits aren't open yet` | no semesters, and separately no tier counts: 403 `benefit_locked`, `Benefits open once officers set the semester dates and event counts.` |
| `hides an inactive resource` | 404 `resource_not_found` |
| `gives no link if it is switched off while opening` | the lookup finds it, the update returns no rows: 404 `resource_not_found` |
| `refuses a signed-out request` | 401; nothing updated |

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run backend/src/routes/benefits.test.ts`

- [ ] **Step 3: Implement**

The list selects active resources only, ordered by tier and then title. Opening looks up the active resource, checks the caller's tier, then runs one `UPDATE … SET open_count = open_count + 1 WHERE id = … AND active RETURNING url`. Nothing is stored about who opened it.

- [ ] **Step 4: Update `docs/PERMISSIONS.md`**

Matrix rows: `POST /api/benefits/resources/:id/open` is `✅ if unlocked` for all three levels. `GET` and `POST /api/admin/benefits/resources`, and `PATCH /api/admin/benefits/resources/:id`, are board and above. Add resources to the logged changes, and extend the Task 6 rule with:

```markdown
The list a member gets never includes links. `POST /api/benefits/resources/:id/open`
is the only way to one, and it refuses a locked resource whatever the caller's level.
It counts opens per resource and records nothing about who opened it.
```

- [ ] **Step 5: Try it against the real database**

With the local stack from the README, as the seeded Top 8: save a semester covering today and the week before, tier counts 1, 2 and 3, and one resource each in tiers 1 and 2. Then, as the seeded member, who has one check-in from 7 days ago: `GET /api/benefits` says tier 1, the tier 1 resource opens and its count becomes 1, and the tier 2 one is refused. Remove that check-in as the Top 8: the member's next request says tier 0.

- [ ] **Step 6: Run all checks.** Expected: everything passes.

- [ ] **Step 7: Commit** as `Let members open the resources they have unlocked`

- [ ] **Step 8: Open pull request 3**, once the user agrees to push. Then tick the criteria this phase meets in #78.
