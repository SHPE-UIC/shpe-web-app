import { notFoundError } from '../middleware/errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * Lower case because Postgres matches a uuid in any case but `===` does not, so an id sent in
 * capitals would slip past a "not on yourself" check and still update the row.
 */
export function uuidParam(
  req: { params: Record<string, string | string[]> },
  name: string,
  message: string,
  code: string,
): string {
  const raw = req.params[name];
  const id = Array.isArray(raw) ? raw[0] : raw;
  if (!isUuid(id)) throw notFoundError(message, code);
  return id.toLowerCase();
}
