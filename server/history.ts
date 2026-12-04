import type { Db } from './db';
import type { HistoryChange } from '../shared/types';

/** Changer id of scheduled jobs (stale snooze, auto-archive). Shown as "System". */
export const SYSTEM_ID = 'system';

/**
 * One card_history row per command; bumps cards.version and last_updated_at.
 * Central place for "any user write clears the stale snooze": every non-system write that reaches here
 * clears snoozed_at (adding an 'unsnoozed' row unless the write was itself a status change). `keepSnooze`: a write that
 * is no sign of activity on the card (a link turned off in its text) leaves the snooze alone.
 */
export function recordHistory(db: Db, cardId: string, changerId: string, changes: HistoryChange[], opts: { keepSnooze?: boolean } = {}): number {
  if (changes.length > 0 && changerId !== SYSTEM_ID && !opts.keepSnooze) {
    const r = db.prepare('UPDATE cards SET snoozed_at=NULL WHERE id=? AND snoozed_at IS NOT NULL').run(cardId);
    if (r.changes && !changes.some((c) => c.kind === 'status')) changes = [...changes, { kind: 'unsnoozed' }];
  }
  if (changes.length === 0) return (db.prepare('SELECT version v FROM cards WHERE id=?').get(cardId) as { v: number }).v;
  const now = Date.now();
  db.prepare('UPDATE cards SET version = version + 1, last_updated_at = ? WHERE id = ?').run(now, cardId);
  const { v } = db.prepare('SELECT version v FROM cards WHERE id=?').get(cardId) as { v: number };
  // Stamp the card's deck/project/milestone/run as of now (after a move: the new values), so the activity feed can scope by them.
  const where = db.prepare('SELECT c.deck_id d, d.project_id p, c.milestone_id m, c.sprint_id s FROM cards c LEFT JOIN decks d ON d.id=c.deck_id WHERE c.id=?').get(cardId) as
    { d: string | null; p: string | null; m: string | null; s: string | null };
  db.prepare('INSERT INTO card_history (card_id, version, changer_id, at, changes_json, deck_id, project_id, milestone_id, sprint_id) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(cardId, v, changerId, now, JSON.stringify(changes), where.d, where.p, where.m, where.s);
  return v;
}

type Move = { from: string | null; to: string | null };
/** Most characters of before/after field values one history row keeps. */
export const FIELD_VALUES_CHARS = 32_000;
/** History changes without the kept field values: for feeds that only name what changed. */
export const lightChanges = (changes: HistoryChange[]): HistoryChange[] => changes.map((c) => { if (!c.values) return c; const { values: _v, ...rest } = c; return { ...rest, hasValues: true }; });
/** The one 'entry' change of a wiki write: the changed field keys, plus the type, key and wiki parent moves that happened. */
export function entryChange(fields: string[], moves: { type?: Move; key?: Move; parent?: Move } = {}, values?: HistoryChange['values']): HistoryChange[] {
  const c: HistoryChange = { kind: 'entry', fields };
  // Bounded: a change too large to keep whole names its fields only, as before.
  if (values && fields.length && JSON.stringify(values).length <= FIELD_VALUES_CHARS) c.values = values;
  for (const m of ['type', 'key', 'parent'] as const) {
    const v = moves[m];
    if (v && v.from !== v.to) c[m] = v;
  }
  return fields.length || c.type || c.key || c.parent ? [c] : [];
}

/** Saves by one person within this long of their run's first save count as one version of the text. */
export const TEXT_COALESCE_MS = 5 * 60_000;
// ponytail: capped by count, not bytes (100 texts of a 200 000 character card is the ceiling); a byte budget if the database grows.
export const TEXTS_PER_CARD = 100;

/**
 * Keeps the card's text as of history version `version`, and once the text before it. A person's quick saves
 * replace their previous kept text instead of adding one; the oldest texts go past TEXTS_PER_CARD.
 */
export function recordText(db: Db, cardId: string, changerId: string, before: string, after: string, version: number): void {
  const now = Date.now();
  const last = db.prepare('SELECT version, changer_id c, since, content = ? same FROM card_texts WHERE card_id=? ORDER BY version DESC LIMIT 1')
    .get(before, cardId) as { version: number; c: string | null; since: number; same: number } | undefined;
  const ins = db.prepare('INSERT INTO card_texts (card_id, version, changer_id, since, content) VALUES (?,?,?,?,?)');
  let since = now;
  // No kept text yet, or the text changed without passing here: keep what this edit started from.
  if (!last || (!last.same && last.version < version - 1)) ins.run(cardId, version - 1, null, now, before);
  else if (last.same && last.c === changerId && now - last.since < TEXT_COALESCE_MS) {
    db.prepare('DELETE FROM card_texts WHERE card_id=? AND version=?').run(cardId, last.version);
    since = last.since;
  }
  ins.run(cardId, version, changerId, since, after);
  db.prepare('DELETE FROM card_texts WHERE card_id=?1 AND version <= (SELECT version FROM card_texts WHERE card_id=?1 ORDER BY version DESC LIMIT 1 OFFSET ?2)').run(cardId, TEXTS_PER_CARD);
}

/** The kept text of one history version and the kept text before it (null: none older). */
export function textAt(db: Db, cardId: string, version: number): { version: number; changerId: string | null; content: string; before: string | null } | null {
  const row = db.prepare('SELECT version, changer_id changerId, content FROM card_texts WHERE card_id=? AND version=?').get(cardId, version) as
    { version: number; changerId: string | null; content: string } | undefined;
  if (!row) return null;
  const prev = db.prepare('SELECT content FROM card_texts WHERE card_id=? AND version<? ORDER BY version DESC LIMIT 1').get(cardId, version) as { content: string } | undefined;
  return { ...row, before: prev?.content ?? null };
}
