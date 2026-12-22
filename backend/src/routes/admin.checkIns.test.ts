import type { Server } from 'node:http';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROLE } from '../roles';

const fb = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));
vi.mock('../auth/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/firebase')>()),
  verifyIdToken: fb.verifyIdToken,
}));

const audit = vi.hoisted(() => ({ recordAudit: vi.fn() }));
vi.mock('../audit', () => audit);

const dbState = vi.hoisted(() => ({
  /** requireAuth's lookup first, then the member being corrected. */
  userRows: [] as unknown[][],
  eventRow: [] as unknown[],
  insertError: null as unknown,
  inserted: [] as Record<string, unknown>[],
  /** What the delete finds. */
  deletedRows: [] as unknown[],
  deleteConditions: [] as unknown[],
}));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () =>
              table === actual.users ? (dbState.userRows.shift() ?? []) : dbState.eventRow,
          }),
        }),
      }),
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          returning: async () => {
            if (dbState.insertError) throw dbState.insertError;
            dbState.inserted.push(values);
            return [{ id: CHECK_IN_ID, ...values, createdAt: CHECKED_IN_AT }];
          },
        }),
      }),
      delete: () => ({
        where: (condition: unknown) => {
          dbState.deleteConditions.push(condition);
          return { returning: async () => dbState.deletedRows };
        },
      }),
    },
  };
});

import { createApp } from '../app';
import { pool } from '../db';

// Letters in the id, so that sending it in capitals is a different string.
const OFFICER = {
  id: 'abcdefab-1111-4111-8111-abcdefabcdef',
  firebaseUid: 'fb-board',
  email: 'officer@uic.edu',
  name: 'Officer',
  role: ROLE.BOARD,
};

const MEMBER = {
  id: '22222222-2222-4222-8222-222222222222',
  firebaseUid: 'fb-member',
  email: 'ana@uic.edu',
  name: 'Ana Lopez',
  role: ROLE.MEMBER,
};

const EVENT_ID = '33333333-3333-4333-8333-333333333333';
const CHECK_IN_ID = '44444444-4444-4444-8444-444444444444';
const CHECKED_IN_AT = new Date('2026-12-01T18:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const eventStarting = (offsetMs: number) => ({
  id: EVENT_ID,
  name: 'Welcome Social',
  points: 5,
  startsAt: new Date(Date.now() + offsetMs),
  endsAt: new Date(Date.now() + offsetMs + 2 * HOUR),
});

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

beforeEach(() => {
  fb.verifyIdToken.mockReset().mockResolvedValue({ uid: OFFICER.firebaseUid, email_verified: true });
  audit.recordAudit.mockReset().mockResolvedValue(undefined);
  dbState.userRows = [[OFFICER], [MEMBER]];
  dbState.eventRow = [eventStarting(-HOUR)];
  dbState.insertError = null;
  dbState.inserted = [];
  dbState.deletedRows = [{ id: CHECK_IN_ID }];
  dbState.deleteConditions = [];
});

const AUTH = { Authorization: 'Bearer good-token', 'Content-Type': 'application/json' };
const attendance = `/api/admin/events/${EVENT_ID}/attendance`;

const add = (body: unknown = { userId: MEMBER.id }, headers: Record<string, string> = AUTH) =>
  fetch(`${base}${attendance}`, { method: 'POST', headers, body: JSON.stringify(body) });

const remove = (userId: string = MEMBER.id, headers: Record<string, string> = AUTH) =>
  fetch(`${base}${attendance}/${userId}`, { method: 'DELETE', headers });

const errorCode = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

const expectNothingWritten = () => {
  expect(dbState.inserted).toEqual([]);
  expect(dbState.deleteConditions).toEqual([]);
  expect(audit.recordAudit).not.toHaveBeenCalled();
};

describe('officer attendance corrections', () => {
  it('adds a check-in worth the event\'s points', async () => {
    const res = await add();

    expect(res.status).toBe(201);
    expect(dbState.inserted).toEqual([{ userId: MEMBER.id, eventId: EVENT_ID, points: 5 }]);
    expect(await res.json()).toEqual({
      checkIn: {
        userId: MEMBER.id,
        name: 'Ana Lopez',
        points: 5,
        checkedInAt: CHECKED_IN_AT.toISOString(),
      },
    });
  });

  it('adds one after the event has ended', async () => {
    dbState.eventRow = [eventStarting(-24 * HOUR)];

    expect((await add()).status).toBe(201);
    expect(dbState.inserted).toHaveLength(1);
  });

  it('refuses before check-in opens', async () => {
    dbState.eventRow = [eventStarting(2 * HOUR)];

    const res = await add();

    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('checkin_too_early');
    expectNothingWritten();
  });

  it('reports a member who is already checked in', async () => {
    dbState.insertError = { code: '23505' };

    const res = await add();

    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('already_checked_in');
    expect(audit.recordAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['your own attendance', OFFICER.id],
    ['your own attendance when the id is in capitals', OFFICER.id.toUpperCase()],
  ])('refuses %s', async (_name, userId) => {
    for (const send of [() => add({ userId }), () => remove(userId)]) {
      dbState.userRows = [[OFFICER], [OFFICER]];

      const res = await send();

      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe('cannot_change_own_attendance');
    }
    expectNothingWritten();
  });

  it.each([{}, { userId: 'x' }])('refuses a user id that is not a uuid: %j', async (body) => {
    const res = await add(body);

    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('user_id_invalid');
    expectNothingWritten();
  });

  it('reports an unknown event or member', async () => {
    for (const send of [() => add(), () => remove()]) {
      dbState.userRows = [[OFFICER], [MEMBER]];
      dbState.eventRow = [];
      let res = await send();
      expect(res.status).toBe(404);
      expect(await errorCode(res)).toBe('event_not_found');

      dbState.userRows = [[OFFICER], []];
      dbState.eventRow = [eventStarting(-HOUR)];
      res = await send();
      expect(res.status).toBe(404);
      expect(await errorCode(res)).toBe('member_not_found');
    }
    expectNothingWritten();
  });

  it('removes a check-in', async () => {
    const res = await remove();

    expect(res.status).toBe(204);
    expect(dbState.deleteConditions).toHaveLength(1);
    // Scoped to this member at this event: anything looser deletes other people's attendance.
    const { sql, params } = new PgDialect().sqlToQuery(dbState.deleteConditions[0] as SQL);
    expect(params).toEqual([MEMBER.id, EVENT_ID]);
    expect(sql).toContain(' and ');
  });

  it('reports a check-in that is not there', async () => {
    dbState.deletedRows = [];

    const res = await remove();

    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('check_in_not_found');
    expect(audit.recordAudit).not.toHaveBeenCalled();
  });

  it('records both in the activity log', async () => {
    await add();
    dbState.userRows = [[OFFICER], [MEMBER]];
    await remove();

    const entry = {
      actor: expect.objectContaining({ id: OFFICER.id }),
      entity: 'check_in',
      entityId: CHECK_IN_ID,
      entityLabel: 'check-in for Ana Lopez at Welcome Social',
    };
    expect(audit.recordAudit.mock.calls).toEqual([
      [{ ...entry, action: 'create' }],
      [{ ...entry, action: 'delete' }],
    ]);
  });

  it('refuses members and signed-out callers', async () => {
    for (const send of [add, remove]) {
      dbState.userRows = [[{ ...OFFICER, role: ROLE.MEMBER }]];
      const res = await send(undefined);
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe('not_board');
    }
    expect((await add({ userId: MEMBER.id }, {})).status).toBe(401);
    expect((await remove(MEMBER.id, {})).status).toBe(401);
    expectNothingWritten();
  });
});
