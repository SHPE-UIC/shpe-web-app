import { and, asc, desc, eq, lt, sql } from 'drizzle-orm';
import { Router } from 'express';
import { avatarUrlFor } from '../avatars/storage';
import { checkinWindow, describeClosedWindow } from '../checkin/window';
import { db } from '../db';
import { recordAudit } from '../audit';
import { isUniqueViolation } from '../db/errors';
import { auditLog, checkIns, events, rsvps, users } from '../db/schema';
import { env } from '../env';
import { requireAuth, requireBoard, requireTop8 } from '../middleware/auth';
import { badRequest, conflict, forbidden, notFoundError } from '../middleware/errors';
import { ROLE, isRole, roleLabel } from '../roles';
import { isUuid, uuidParam } from './params';

function routeId(req: { params: Record<string, string | string[]> }): string {
  return uuidParam(req, 'id', 'Not found', 'not_found');
}

export const adminRoutes = Router();

adminRoutes.use(requireAuth, requireBoard);

/**
 * Headline numbers for the dashboard.
 *
 * Deliberately excludes the demographic column. Gender is collected at signup
 * but is not engagement data, and putting it on a screen every officer can
 * open is a privacy cost with no analytical return. See docs/PERMISSIONS.md.
 *
 * Majors are the one profile answer reported here, and only as chapter-wide
 * counts — never attached to a name. "How many of us study Computer Science"
 * is a planning question; "which of us does" is not one this screen answers.
 */
adminRoutes.get('/overview', async (_req, res) => {
  const [eventStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      upcoming: sql<number>`count(*) filter (where ${events.endsAt} >= now())::int`,
      past: sql<number>`count(*) filter (where ${events.endsAt} < now())::int`,
      fromCalendar: sql<number>`count(*) filter (where ${events.source} = 'google_calendar')::int`,
    })
    .from(events);

  const [memberStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      board: sql<number>`count(*) filter (where ${users.role} >= ${ROLE.BOARD})::int`,
      topEight: sql<number>`count(*) filter (where ${users.role} >= ${ROLE.TOP8})::int`,
      joinedLast30Days: sql<number>`count(*) filter (where ${users.createdAt} >= now() - interval '30 days')::int`,
    })
    .from(users);

  const [checkInStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      uniqueAttendees: sql<number>`count(distinct ${checkIns.userId})::int`,
      pointsAwarded: sql<number>`coalesce(sum(${checkIns.points}), 0)::int`,
    })
    .from(checkIns);

  /**
   * Attendance averaged over events that have finished.
   *
   * Both halves must come from the same population. Dividing *all* check-ins by
   * the number of finished events counts attendance at events still in progress
   * against a denominator that excludes them, which inflates the average — it
   * read 3.0 in testing when the only finished event had nobody there.
   */
  const [finished] = await db
    .select({
      events: sql<number>`count(distinct ${events.id})::int`,
      checkIns: sql<number>`count(${checkIns.id})::int`,
    })
    .from(events)
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(lt(events.endsAt, sql`now()`));

  /**
   * How the chapter divides by programme.
   *
   * `unnest` rather than a join table: the array holds a handful of canonical
   * values per member and the chapter is a few hundred people, so the cost of
   * a second table would buy nothing. An 'Other' answer is not counted — it
   * lives in `major_other`, is not one of MAJOR_OPTIONS, and is not a category.
   */
  const majorStats = await db
    .select({
      major: sql<string>`unnest(${users.majors})`,
      members: sql<number>`count(*)::int`,
    })
    .from(users)
    .groupBy(sql`1`)
    .orderBy(desc(sql`2`), asc(sql`1`));

  const totalMembers = memberStats?.total ?? 0;
  const finishedEvents = finished?.events ?? 0;
  const uniqueAttendees = checkInStats?.uniqueAttendees ?? 0;

  res.json({
    events: eventStats,
    members: memberStats,
    majors: majorStats,
    checkIns: checkInStats,

    // The numbers an officer can actually act on, rather than raw totals.
    engagement: {
      averageAttendance:
        finishedEvents > 0
          ? Math.round(((finished?.checkIns ?? 0) / finishedEvents) * 10) / 10
          : 0,

      /** So the app can say "no finished events yet" rather than showing 0. */
      finishedEvents,

      // Share of members who have ever checked in.
      participationRate:
        totalMembers > 0 ? Math.round((uniqueAttendees / totalMembers) * 100) : 0,

      neverAttended: Math.max(totalMembers - uniqueAttendees, 0),
    },
  });
});

/** Every event with its attendance, newest first. */
adminRoutes.get('/events', async (_req, res) => {
  const rows = await db
    .select({
      id: events.id,
      name: events.name,
      tag: events.tag,
      points: events.points,
      source: events.source,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      // leftJoin so an event nobody attended still appears, with zero.
      attendees: sql<number>`count(${checkIns.id})::int`,
    })
    .from(events)
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .groupBy(events.id)
    .orderBy(desc(events.startsAt));

  res.json({
    events: rows.map((row) => ({
      ...row,
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
    })),
  });
});

/** Who checked in to one event, and who said beforehand that they would. */
adminRoutes.get('/events/:id/attendance', async (req, res) => {
  const id = routeId(req);

  const [event] = await db.select().from(events).where(eq(events.id, id)).limit(1);
  if (!event) throw notFoundError('That event does not exist', 'event_not_found');

  const rows = await db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      schoolLevel: users.schoolLevel,
      avatarPath: users.avatarPath,
      points: checkIns.points,
      checkedInAt: checkIns.createdAt,
    })
    .from(checkIns)
    .innerJoin(users, eq(checkIns.userId, users.id))
    .where(eq(checkIns.eventId, id))
    .orderBy(asc(checkIns.createdAt));

  // Each RSVP with whether that member then checked in, so a past event reads
  // as "said they'd come, and did" against "said they'd come, and didn't".
  const rsvpRows = await db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      avatarPath: users.avatarPath,
      rsvpAt: rsvps.createdAt,
      checkedIn: sql<boolean>`${checkIns.id} is not null`,
    })
    .from(rsvps)
    .innerJoin(users, eq(rsvps.userId, users.id))
    .leftJoin(checkIns, and(eq(checkIns.userId, rsvps.userId), eq(checkIns.eventId, rsvps.eventId)))
    .where(eq(rsvps.eventId, id))
    .orderBy(asc(rsvps.createdAt));

  res.json({
    event: {
      id: event.id,
      name: event.name,
      tag: event.tag,
      points: event.points,
      startsAt: event.startsAt.toISOString(),
      endsAt: event.endsAt.toISOString(),
    },
    attendance: rows.map(({ avatarPath, ...row }) => ({
      ...row,
      avatarUrl: avatarUrlFor(avatarPath),
      checkedInAt: row.checkedInAt.toISOString(),
    })),
    rsvps: rsvpRows.map(({ avatarPath, ...row }) => ({
      ...row,
      avatarUrl: avatarUrlFor(avatarPath),
      rsvpAt: row.rsvpAt.toISOString(),
    })),
  });
});

/**
 * The event and member an attendance correction is about.
 *
 * Attendance decides points and benefits, so an officer's own is refused before
 * anything is looked up. Both ids must already be lower case for that to hold.
 */
async function correctionTarget(officerId: string, eventId: string, userId: string) {
  if (userId === officerId) {
    throw forbidden(
      'You cannot change your own attendance. Ask another officer to do it.',
      'cannot_change_own_attendance',
    );
  }

  const [event] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
  if (!event) throw notFoundError('That event does not exist', 'event_not_found');

  const [member] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!member) throw notFoundError('That member does not exist', 'member_not_found');

  return { event, member, label: `check-in for ${member.name} at ${event.name}` };
}

/** Add a check-in a member missed, for instance because their phone was dead. */
adminRoutes.post('/events/:id/attendance', async (req, res) => {
  const eventId = routeId(req);
  const userId = (req.body as { userId?: unknown } | null)?.userId;
  if (!isUuid(userId)) throw badRequest('Choose a member to check in', 'user_id_invalid');

  const { event, member, label } = await correctionTarget(
    req.currentUser!.id,
    eventId,
    userId.toLowerCase(),
  );

  // No closing time, unlike a scan: a correction usually comes after the event.
  const window = checkinWindow(event, new Date(), env.checkinEarlyMinutes);
  if (!window.open && window.reason === 'too_early') {
    throw badRequest(describeClosedWindow(window), 'checkin_too_early');
  }

  let created;
  try {
    [created] = await db
      .insert(checkIns)
      .values({ userId: member.id, eventId: event.id, points: event.points })
      .returning();
  } catch (err) {
    // The unique index, not a lookup first, so a scan landing at the same moment cannot slip by.
    if (isUniqueViolation(err)) {
      throw conflict(`${member.name} is already checked in to ${event.name}.`, 'already_checked_in');
    }
    throw err;
  }

  await recordAudit({
    actor: req.currentUser!,
    action: 'create',
    entity: 'check_in',
    entityId: created!.id,
    entityLabel: label,
  });

  res.status(201).json({
    checkIn: {
      userId: member.id,
      name: member.name,
      points: created!.points,
      checkedInAt: created!.createdAt.toISOString(),
    },
  });
});

/** Remove a wrong check-in. */
adminRoutes.delete('/events/:id/attendance/:userId', async (req, res) => {
  const eventId = routeId(req);
  const userId = uuidParam(req, 'userId', 'That member does not exist', 'member_not_found');

  const { event, member, label } = await correctionTarget(req.currentUser!.id, eventId, userId);

  const [removed] = await db
    .delete(checkIns)
    .where(and(eq(checkIns.userId, member.id), eq(checkIns.eventId, event.id)))
    .returning();
  if (!removed) {
    throw notFoundError(`${member.name} is not checked in to ${event.name}.`, 'check_in_not_found');
  }

  await recordAudit({
    actor: req.currentUser!,
    action: 'delete',
    entity: 'check_in',
    entityId: removed.id,
    entityLabel: label,
  });

  res.status(204).end();
});

/**
 * Recent officer changes, newest first.
 *
 * Reads the snapshot columns rather than joining users and events, so an entry
 * still makes sense after the officer or the thing they changed is deleted —
 * which is exactly when a log is worth having.
 */
adminRoutes.get('/activity', async (req, res) => {
  const requested = Number(req.query.limit);
  const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 200) : 50;

  const rows = await db
    .select()
    .from(auditLog)
    .orderBy(desc(auditLog.createdAt))
    .limit(limit);

  res.json({
    activity: rows.map((row) => ({
      id: row.id,
      actorEmail: row.actorEmail,
      action: row.action,
      entity: row.entity,
      entityId: row.entityId,
      entityLabel: row.entityLabel,
      changedFields: row.changedFields,
      createdAt: row.createdAt.toISOString(),
    })),
  });
});

/**
 * The member roster, most engaged first.
 *
 * Note the select list: name, email, school level, member ID, role, join date,
 * and attendance. No gender, no majors, and no UIN — the last of those is Top 8
 * material and has its own route below, guarded at the level it needs.
 */
adminRoutes.get('/members', async (_req, res) => {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      schoolLevel: users.schoolLevel,
      memberId: users.memberId,
      avatarPath: users.avatarPath,
      role: users.role,
      createdAt: users.createdAt,
      eventsAttended: sql<number>`count(${checkIns.id})::int`,
      pointsEarned: sql<number>`coalesce(sum(${checkIns.points}), 0)::int`,
    })
    .from(users)
    .leftJoin(checkIns, eq(checkIns.userId, users.id))
    .groupBy(users.id)
    .orderBy(desc(sql`count(${checkIns.id})`), asc(users.name));

  res.json({
    members: rows.map(({ avatarPath, ...row }) => ({
      ...row,
      avatarUrl: avatarUrlFor(avatarPath),
      roleLabel: roleLabel(row.role),
      createdAt: row.createdAt.toISOString(),
    })),
  });
});

/**
 * One member's UIN. Top 8 only.
 *
 * Its own route rather than a column on the roster above, because that roster
 * is guarded `requireBoard`: a Top 8 value inside a board-guarded payload would
 * mean the guard no longer describes what the route returns, and the field
 * would survive any later edit of that select list unnoticed. Here the guard
 * sits on the thing it protects, and one UIN is fetched only when an officer
 * deliberately opens one member.
 */
adminRoutes.get('/members/:id/uin', requireTop8, async (req, res) => {
  const id = routeId(req);

  const [member] = await db
    .select({ uin: users.uin })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);

  if (!member) throw notFoundError('That member does not exist', 'member_not_found');

  res.json({ uin: member.uin ?? null });
});

/**
 * Set another member's level. Top 8 only.
 *
 * Two refusals stand between this and a chapter locked out of its own admin
 * tools, because nothing short of SQL against the database could undo either:
 *
 *  - you cannot change your own level, which is the likely mis-tap
 *  - the number of top 8s can never reach zero
 *
 * Both are enforced here rather than in the UI, which only hides the controls.
 */
adminRoutes.patch('/members/:id/role', requireTop8, async (req, res) => {
  const targetId = routeId(req);
  const role = (req.body as { role?: unknown } | null)?.role;

  if (!isRole(role)) {
    throw badRequest('Role must be 0 (member), 1 (board member), or 2 (top 8)', 'role_invalid');
  }

  if (targetId === req.currentUser!.id) {
    throw forbidden(
      'You cannot change your own level. Ask another top 8 to do it.',
      'cannot_change_own_role',
    );
  }

  const [target] = await db.select().from(users).where(eq(users.id, targetId)).limit(1);
  if (!target) throw notFoundError('That member does not exist', 'member_not_found');

  if (target.role === role) {
    throw badRequest(`${target.name} is already a ${roleLabel(role)}.`, 'role_unchanged');
  }

  // Demoting the last top 8 would leave nobody able to promote anyone, and no
  // endpoint could recover it.
  if (target.role === ROLE.TOP8 && role < ROLE.TOP8) {
    const [{ remaining }] = await db
      .select({ remaining: sql<number>`count(*) filter (where ${users.role} >= ${ROLE.TOP8})::int` })
      .from(users);

    if (remaining <= 1) {
      throw conflict(
        'This is the only Top 8. Promote someone else first, or the chapter would have nobody who can manage levels.',
        'last_top8',
      );
    }
  }

  const [updated] = await db
    .update(users)
    .set({ role })
    .where(eq(users.id, targetId))
    .returning();

  await recordAudit({
    actor: req.currentUser!,
    action: 'update',
    entity: 'member',
    entityId: updated!.id,
    entityLabel: updated!.name,
    changedFields: [`role: ${roleLabel(target.role)} to ${roleLabel(role)}`],
  });

  res.json({
    member: {
      id: updated!.id,
      name: updated!.name,
      email: updated!.email,
      role: updated!.role,
      roleLabel: roleLabel(updated!.role),
    },
  });
});
