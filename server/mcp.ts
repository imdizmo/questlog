/**
 * MCP server: JSON-RPC 2.0 over `POST /mcp` (Streamable HTTP, answered as application/json; no sessions, no SSE).
 *
 * - Auth: personal API tokens only (`jtut_…`; an org token is 401 invalid_token), and only while settings.mcpEnabled.
 * - Limits: per token a burst of MCP_LIMITS.burst requests, then one per second; workspace tool calls per UTC day
 *   (the lower of settings.mcpDailyLimit and the plan's, null = unlimited; 429 mcp_daily_limit).
 * - Tools are thin wrappers acting as the token's user: reads use the shared visibility rules (canSeeCard,
 *   visibleProjectIds, cardVisibleSql, runQuery), writes go through dispatchAll (access, guardians, history, live
 *   events), so no command logic lives here.
 * - Delete tools need a write token created with "May delete" (tokens.ts tokenMayDelete; off for every older token),
 *   on top of the rights the same command needs through the API.
 * - Tool failures are `isError: true` results; protocol errors are JSON-RPC errors; auth and limits are HTTP errors.
 */
import { z } from 'zod';
import * as Y from 'yjs';
import pkg from '../package.json' with { type: 'json' };
import { newId, toCamel, tx, type Db } from './db';
import { anyBoardRow, boardAccess, boardHooks } from './boards';
import { containerAt, DEFAULT_SIZE, NODE_TYPES, snap, spotBeside, type BoardEdge, type BoardNode } from '../shared/board';
import { AppError } from './errors';
import { textAt } from './history';
import { unifiedDiff } from '../shared/diff';
import { now } from './auth';
import { mcpDailyLimit } from './billing';
import { dispatchAll, type ChangeEvent } from './dispatch';
import { can, isActiveMember, visibleProjectIds, type Actor } from './permissions';
import { bearerOf, tokenActor, tokenCanDelete, tokenMayDelete, TOKEN_PREFIX } from './tokens';
import { canSeeCard, cardProjectId } from './access';
import { cardVisibleSql } from './snapshot';
import { runQuery } from './query';
import { CARD_SELECT, accountRow, deckRow } from './commands/rows';
import { searchTokenSchema } from './commands/search';
import { dueDateSchema, effortSchema, prioritySchema } from './commands/cards';
import { milestoneRow } from './commands/milestones';
import { derivedStatus, titleOf } from '../shared/cards';
import { compileSearch, MAX_CHIPS, type SearchCtx } from '../shared/search';
import { colors } from '../shared/schedule';
import { TEMPLATE_IDS } from '../shared/templates';
import { DEFAULT_SETTINGS, type AccountSettings, type Card, type ResolvableContext } from '../shared/types';

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_SERVER_INFO = { name: 'questlog', version: pkg.version } as const;
export const MCP_LIMITS = {
  /** Text of one tool result. */
  resultBytes: 50 * 1024,
  /** Requests a token may make at once, then `refillPerSec`. */
  burst: 60,
  refillPerSec: 1,
  /** Tokens (and IPs) the limiters remember; least recently seen evicted first. */
  maxKeys: 10_000,
  /** Failed authentications per IP before 429: a burst of 40, then 8 per second. */
  authFailBurst: 40,
  authFailPerSec: 8,
  createCards: 50,
  /** Tasks one delete_cards call may delete. */
  deleteCards: 100,
  listMax: 200,
  /** Characters of one comment entry, history change or card snippet a read tool loads (cut in SQL). */
  textChars: 2000,
  /** Comment entries one get_comments call loads in total. */
  entriesPerCall: 2000,
  /** Open threads get_card lists. */
  openThreads: 200,
  /** Wall time a search_cards scan may take before it answers with what it found (hasMore). */
  searchMs: 2000,
  /** Operations one edit_vision_board call may make. */
  boardOps: 200,
} as const;

/**
 * Collects rows until their text reaches the result cap: read tools stop loading there (hasMore) instead of
 * building a large value for capResult to cut down.
 */
class ResultBudget {
  private used = 0;
  /** Counts one row; false once the rows so far fill the result (the row is then left out). */
  take(row: unknown): boolean {
    const n = Buffer.byteLength(JSON.stringify(row));
    if (this.used > 0 && this.used + n > MCP_LIMITS.resultBytes) return false;
    this.used += n;
    return true;
  }
}
/** SQL for a text column cut to MCP_LIMITS.textChars, plus a flag when it was cut. */
const cutSql = (col: string, as: string) =>
  `substr(${col}, 1, ${MCP_LIMITS.textChars}) ${as}, length(${col}) > ${MCP_LIMITS.textChars} ${as}_cut`;
/** Folds `<x>Cut` flags from cutSql into `truncated: true` on the row (and drops them when false). */
const foldCut = (r: Record<string, unknown>): Record<string, unknown> => {
  let cut = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k.endsWith('Cut')) cut ||= !!v; else out[k] = v;
  }
  return cut ? { ...out, truncated: true } : out;
};

// ---------------------------------------------------------------------------------------------------------------
// Limits

/** Token bucket per key: `cap` at once, refilled at `perSec`. The map is LRU-bounded at `maxKeys`. */
export class BurstLimiter {
  private buckets = new Map<string, { n: number; t: number }>();
  constructor(private cap: number, private perSec: number, private maxKeys: number = MCP_LIMITS.maxKeys) {}

  get size(): number {
    return this.buckets.size;
  }

  private level(key: string, t: number): number {
    const b = this.buckets.get(key);
    return b ? Math.min(this.cap, b.n + ((t - b.t) / 1000) * this.perSec) : this.cap;
  }

  /** Seconds until one request would be allowed (0 = now), without taking it. */
  peek(key: string, t: number = now()): number {
    const n = this.level(key, t);
    return n >= 1 ? 0 : Math.max(1, Math.ceil((1 - n) / this.perSec));
  }

  /** Takes one request: 0 when allowed, else the seconds to wait (nothing is taken). */
  take(key: string, t: number = now()): number {
    const wait = this.peek(key, t);
    const n = this.level(key, t);
    this.buckets.delete(key); // re-inserted: most recently used last
    this.buckets.set(key, { n: wait ? n : n - 1, t });
    while (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value!);
    return wait;
  }
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const settingsOf = (db: Db): AccountSettings => ({ ...DEFAULT_SETTINGS, ...(accountRow(db).settings as Partial<AccountSettings>) });

/** Counts one tool call against today's workspace limit (429 mcp_daily_limit when it is used up). */
function countCall(db: Db, tokenId: string, limit: number | null): void {
  const t = now();
  const day = utcDay(t);
  tx(db, () => {
    const used = (db.prepare('SELECT count FROM mcp_calls WHERE day=?').get(day) as { count: number } | undefined)?.count ?? 0;
    if (limit !== null && used >= limit) {
      const midnight = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
      throw new AppError(429, 'mcp_daily_limit', { limit }, { 'retry-after': String(Math.max(1, Math.ceil((midnight - t) / 1000))) });
    }
    db.prepare('INSERT INTO mcp_calls (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count=count+1').run(day);
    db.prepare('UPDATE mcp_connections SET calls=calls+1 WHERE token_id=?').run(tokenId);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Tool helpers

interface ToolCtx {
  db: Db;
  actor: Actor;
  /** Runs commands as the actor in one transaction and publishes their live events; returns each command's payload. */
  run(calls: { name: string; payload: unknown }[]): any[];
}
interface Tool {
  description: string;
  schema: z.ZodObject;
  run(c: ToolCtx, input: any): unknown;
}

const notFound = () => new AppError(404, 'not_found');
const limit = (dflt = 50) => z.number().int().min(1).max(MCP_LIMITS.listMax).default(dflt).describe(`Most items to return (1-${MCP_LIMITS.listMax}).`);
const cardRef = z.string().min(1).max(64).describe('Task id, or its number (e.g. "42").');
const marks = (n: number) => Array(n).fill('?').join(',');
const rowsOf = (db: Db, sql: string, ...args: any[]) => (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => toCamel<any>(r));
/** LIKE pattern for a literal substring. */
const likeOf = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

/** A card the actor may see (never a deleted one), by id or number; else 404 not_found. */
function resolveCard(db: Db, actor: Actor, ref: string): Card {
  const seq = /^#?\d+$/.test(ref) ? Number(ref.replace('#', '')) : null;
  const r = db.prepare(`SELECT ${CARD_SELECT} FROM cards WHERE id=?${seq !== null ? ' OR seq=?' : ''} LIMIT 1`).get(...(seq !== null ? [ref, seq] : [ref])) as Record<string, unknown> | undefined;
  if (!r) throw notFound();
  const card = toCamel<Card>(r);
  if (card.visibility === 'deleted' || !canSeeCard(db, actor, card, card.deckId ? cardProjectId(db, card.id) : null)) throw notFound();
  return card;
}

const openContextsOf = (db: Db, cardId: string) =>
  new Set((db.prepare('SELECT context FROM resolvables WHERE card_id=? AND is_closed=0').all(cardId) as { context: ResolvableContext }[]).map((r) => r.context));

/** The fields an agent needs to recognise and act on a card. */
/** Drops what says nothing: null, empty lists, isDoc false, visibility default. A missing field means "none". */
const lean = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([k, v]) => !(v == null || (Array.isArray(v) && !v.length) || (k === 'isDoc' && v === false) || (k === 'visibility' && v === 'default')))) as Partial<T>;
/** Words of a search text (at most 8): a task matches when every word is in its text or in a comment on it. */
const wordsOf = (text: string | undefined) => (text ?? '').split(/\s+/).filter(Boolean).slice(0, 8);
/** About 200 characters round the first of the words in `text`, on one line; null when none is there. */
function snippetOf(text: string, words: string[]): string | null {
  const low = text.toLowerCase();
  const at = words.map((w) => low.indexOf(w.toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (at === undefined) return null;
  const from = Math.max(0, at - 60);
  return `${from ? '…' : ''}${text.slice(from, from + 200).replace(/\s+/g, ' ').trim()}${from + 200 < text.length ? '…' : ''}`;
}
const dayMs = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).transform((d) => Date.parse(`${d}T00:00:00Z`));

function compactCard(c: Card, open: Set<ResolvableContext>, withContent = false) {
  return lean({
    id: c.id, seq: c.seq, title: titleOf(c.content), status: c.status, workflowStatus: derivedStatus(c, open),
    deckId: c.deckId, assigneeId: c.assigneeId, priority: c.priority, effort: c.effort, dueDate: c.dueDate,
    masterTags: c.masterTags, milestoneId: c.milestoneId, sprintId: c.sprintId, parentCardId: c.parentCardId,
    isDoc: c.isDoc, visibility: c.visibility, lastUpdatedAt: c.lastUpdatedAt,
    ...(withContent ? { content: c.content } : {}),
  });
}

/** Cards of the visible card set in hand order for one user (the actor's view of that Hand). */
function handCards(db: Db, actor: Actor, userId: string): Card[] {
  const ids = (db.prepare('SELECT card_id c FROM hand_cards WHERE user_id=? ORDER BY sort_index').all(userId) as { c: string }[]).map((r) => r.c);
  const out: Card[] = [];
  for (const id of ids) {
    try { out.push(resolveCard(db, actor, id)); } catch { /* not visible to the actor */ }
  }
  return out;
}

/**
 * Delete tools: a write token created with "May delete" (tokens.ts tokenCanDelete, the rule dispatch applies to every
 * deleting command; checked here first for MCP's own, clearer error). The command then checks the user's own rights as
 * through the API (content.edit, guardians, milestone management).
 */
function assertMayDelete(c: ToolCtx): void {
  if (!c.actor.scopes.includes('write')) throw new AppError(403, 'missing_scope', { requiredScope: 'write' });
  if (!tokenCanDelete(c.db, c.actor)) {
    throw new AppError(403, 'delete_not_allowed', { reason: 'This token may not delete. Create a personal token with "May delete" ticked (API tokens) to use the delete tools.' });
  }
}

/** A milestone the actor can see (same rule as list_milestones), else 404 not_found. */
function visibleMilestone(c: ToolCtx, id: string) {
  const m = milestoneRow(c.db, id);
  const visible = m && (m.isGlobal ? isActiveMember(c.db, c.actor) : m.projectIds.some((p) => visibleProjectIds(c.db, c.actor).has(p)));
  if (!m || !visible) throw notFound();
  return m;
}

const query = (c: ToolCtx, root: unknown[]) => runQuery(c.db, c.actor, { _root: root }) as any;

// ---------------------------------------------------------------------------------------------------------------
// Inputs shared by the write tools

const cardFields = {
  assigneeId: z.string().nullable().optional().describe('Owner user id (list_members), or null for none.'),
  priority: prioritySchema.nullable().optional().describe('a = high, b = medium, c = low.'),
  effort: effortSchema.nullable().optional(),
  masterTags: z.array(z.string()).max(100).optional().describe("Project tag names (the project's existing tags)."),
  dueDate: dueDateSchema.nullable().optional().describe('YYYY-MM-DD.'),
  parentCardId: z.string().nullable().optional().describe('Hero task id to put this task under.'),
};
const newCard = z.object({
  deckId: z.string().describe('List id (list_decks).'),
  content: z.string().min(1).max(200_000).describe('Markdown; the first line is the title.'),
  isDoc: z.boolean().optional().describe('Create a doc task.'),
  putInQueue: z.boolean().optional().describe("Also put it in the owner's Hand."),
  ...cardFields,
});
const cardChanges = {
  status: z.enum(['not_started', 'started', 'done']).optional(),
  visibility: z.enum(['default', 'archived']).optional().describe('archived hides the task; default restores it.'),
  assigneeId: cardFields.assigneeId,
  priority: cardFields.priority,
  effort: cardFields.effort,
  milestoneId: z.string().nullable().optional(),
  sprintId: z.string().nullable().optional().describe('Run id (list_runs), or null.'),
  deckId: z.string().optional().describe('Move to this list.'),
};
const milestoneFields = {
  name: z.string().trim().min(1).max(200),
  date: dueDateSchema.nullable().optional().describe('End date, YYYY-MM-DD.'),
  startDate: dueDateSchema.nullable().optional().describe('YYYY-MM-DD.'),
  color: z.enum(colors).optional(),
  isGlobal: z.boolean().optional().describe('Covers every project (admins only).'),
  projectIds: z.array(z.string()).max(500).optional().describe('Projects it covers (needed unless global).'),
};

// ---------------------------------------------------------------------------------------------------------------
// Vision boards

const SIDES = ['left', 'right', 'top', 'bottom'] as const;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The board of a task the actor can see, with their access; null when the task has none. 403 when the vision-board
 * setting is off or `need` is edit and they may only look.
 */
function hostBoard(c: ToolCtx, ref: string, need: 'view' | 'edit') {
  if ((settingsOf(c.db) as { visionBoardEnabled?: boolean }).visionBoardEnabled === false) throw new AppError(403, 'feature_disabled');
  const card = resolveCard(c.db, c.actor, ref);
  const id = (c.db.prepare("SELECT id FROM vision_boards WHERE card_id=? AND kind='card'").get(card.id) as { id: string } | undefined)?.id;
  const b = id ? anyBoardRow(c.db, id) : undefined;
  if (!b) return null;
  const level = boardAccess(c.db, c.actor, b);
  if (level === 'none') throw notFound();
  if (need === 'edit' && level !== 'edit') throw new AppError(403, 'read_only');
  return { ...b, level };
}

/** A board's nodes and lines as they are now (the live room's doc when it is open). Malformed entries are skipped. */
function boardOf(db: Db, boardId: string): { nodes: BoardNode[]; edges: BoardEdge[] } {
  const live = boardHooks.liveDoc(boardId);
  const doc = live ?? new Y.Doc();
  try {
    if (!live) {
      const r = db.prepare('SELECT doc FROM vision_boards WHERE id=?').get(boardId) as { doc: Uint8Array | null } | undefined;
      if (r?.doc && r.doc.byteLength) Y.applyUpdate(doc, r.doc);
    }
    const nodes: BoardNode[] = [], edges: BoardEdge[] = [];
    doc.getMap<unknown>('nodes').forEach((m, id) => {
      if (!(m instanceof Y.Map)) return;
      const type = m.get('type'), value = m.get('value'), pos = m.get('pos'), color = m.get('color');
      if (!(NODE_TYPES as readonly unknown[]).includes(type) || !isObj(value) || !isObj(pos)) return;
      if (![pos.x, pos.y, pos.w, pos.h].every(Number.isFinite)) return;
      nodes.push({ id, type: type as BoardNode['type'], value, pos: { x: pos.x, y: pos.y, w: pos.w, h: pos.h, parent: typeof pos.parent === 'string' ? pos.parent : null },
        ...(typeof color === 'string' ? { color: color as BoardNode['color'] } : {}) });
    });
    doc.getMap<unknown>('edges').forEach((m, id) => {
      if (!(m instanceof Y.Map)) return;
      const v = m.get('value'), label = m.get('label');
      if (!isObj(v) || !isObj(v.source) || !isObj(v.target) || typeof v.source.nodeId !== 'string' || typeof v.target.nodeId !== 'string') return;
      edges.push({ id, value: v as BoardEdge['value'], ...(typeof label === 'string' ? { label } : {}) });
    });
    return { nodes, edges };
  } finally {
    if (!live) doc.destroy();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Tools

const TOOLS: Record<string, Tool> = {
  // ---- reads ----
  get_context: {
    description: 'Who you are acting as, the workspace, its projects and enabled features. Call this first.',
    schema: z.object({}),
    run({ db, actor }) {
      const s = settingsOf(db);
      const vis = [...visibleProjectIds(db, actor)];
      const role = (db.prepare('SELECT role FROM account_roles WHERE user_id=?').get(actor.id) as { role: string } | undefined)?.role ?? null;
      return {
        user: { id: actor.id, name: actor.name, role, timezone: actor.timezone },
        token: { access: actor.scopes.includes('write') ? 'write' : 'read', role: actor.tokenRole, projectIds: actor.projectIds, mayDelete: tokenMayDelete(db, actor.tokenId) },
        workspace: { name: accountRow(db).name },
        projects: vis.length ? rowsOf(db, `SELECT id, seq, name, is_archived FROM projects WHERE id IN (${marks(vis.length)}) ORDER BY seq`, ...vis) : [],
        features: {
          milestones: s.milestonesEnabled, runs: s.sprintsEnabled, timeTracking: s.timeTrackingMode != null,
          dueDates: s.dueDateEnabled, dependencies: s.dependenciesEnabled,
        },
        priorityLabels: s.priorityLabels,
        today: utcDay(now()),
      };
    },
  },
  list_decks: {
    description: 'Lists you can see, optionally of one project.',
    schema: z.object({ projectId: z.string().optional() }),
    run({ db, actor }, { projectId }) {
      const vis = [...visibleProjectIds(db, actor)].filter((p) => !projectId || p === projectId);
      if (!vis.length) return { items: [] };
      return { items: rowsOf(db, `SELECT id, seq, title, project_id, space_id, deck_type FROM decks WHERE project_id IN (${marks(vis.length)}) ORDER BY seq LIMIT 3000`, ...vis) };
    },
  },
  search_cards: {
    description: 'Find tasks by words (text), search tokens (as in the app search bar) and/or changes since a day. With text: every word must be in the task or in a comment on it; tasks with all words in the title come first, then newest; each hit has a snippet. No arguments: the newest tasks.',
    schema: z.object({
      text: z.string().min(1).max(200).optional().describe('Words, case-insensitive, in any order: all must be in the task text or its comments.'),
      changedSince: dayMs.optional().describe('YYYY-MM-DD (UTC): only tasks changed or commented on since that day.'),
      tokens: z.array(searchTokenSchema).max(MAX_CHIPS).optional()
        .describe('Search tokens {category, value, isNegated, op?}, e.g. {category:"status", value:"started", isNegated:false}; owner/creator/mentioned take user ids, deck/milestone/sprint take ids.'),
      forceOr: z.boolean().optional().describe('Match any token instead of all.'),
      deckId: z.string().optional(),
      includeArchived: z.boolean().optional(),
      includeContent: z.boolean().optional().describe('Include each task\'s full content.'),
      fields: z.enum(['brief', 'all']).default('brief').describe('brief: number, title, status, list name, day last changed, parent number, snippet. all: every field, ids included.'),
      limit: limit(),
      offset: z.number().int().min(0).max(100_000).default(0),
    }),
    run({ db, actor }, input) {
      const vis = [...visibleProjectIds(db, actor)];
      const scope = cardVisibleSql(db, actor, vis, 'cards');
      const where = [scope.sql, input.includeArchived ? "cards.visibility IN ('default','archived')" : "cards.visibility='default'"];
      const args: unknown[] = [...scope.args];
      if (input.deckId) { where.push('cards.deck_id=?'); args.push(input.deckId); }
      // ponytail: LIKE scan per word (tasks and their comments) under the searchMs budget; FTS5 when a workspace outgrows it.
      const words = wordsOf(input.text);
      const inComment = "EXISTS(SELECT 1 FROM resolvables r JOIN resolvable_entries e ON e.resolvable_id=r.id WHERE r.card_id=cards.id AND ";
      for (const w of words) { where.push(`(cards.content LIKE ? ESCAPE '\\' OR ${inComment}e.content LIKE ? ESCAPE '\\'))`); args.push(likeOf(w), likeOf(w)); }
      if (input.changedSince !== undefined) { where.push(`(cards.last_updated_at >= ? OR ${inComment}e.created_at >= ?))`); args.push(input.changedSince, input.changedSince); }
      // Title hits first: every word in the first line's reach (120 characters).
      const titleFirst = words.length ? `CASE WHEN ${words.map(() => "substr(cards.content, 1, 120) LIKE ? ESCAPE '\\'").join(' AND ')} THEN 0 ELSE 1 END, ` : '';
      const orderArgs = words.map(likeOf);
      const commentHit = db.prepare(`SELECT substr(e.content, 1, ${MCP_LIMITS.textChars}) c FROM resolvables r JOIN resolvable_entries e ON e.resolvable_id=r.id WHERE r.card_id=? AND e.content LIKE ? ESCAPE '\\' ORDER BY e.created_at DESC LIMIT 1`);
      const snippet = (card: Card): string | null => {
        const body = card.content.slice(card.content.indexOf('\n') + 1 || card.content.length, MCP_LIMITS.textChars * 10);
        const inBody = snippetOf(body, words);
        if (inBody) return inBody;
        for (const w of words) {
          const hit = commentHit.get(card.id, likeOf(w)) as { c: string } | undefined;
          if (hit) return `comment: ${snippetOf(hit.c, words) ?? hit.c.slice(0, 200)}`;
        }
        return null;
      };
      // Open thread kinds are looked up per scanned card (indexed), not loaded for the whole workspace.
      const openStmt = db.prepare('SELECT context FROM resolvables WHERE card_id=? AND is_closed=0');
      const openOf = (id: string) => new Set((openStmt.all(id) as { context: ResolvableContext }[]).map((r) => r.context));
      const personal = new Map<string, string[]>();
      for (const r of db.prepare('SELECT card_id, tag FROM user_card_tags WHERE user_id=?').all(actor.id) as { card_id: string; tag: string }[]) {
        personal.set(r.card_id, [...(personal.get(r.card_id) ?? []), r.tag]);
      }
      const subs = db.prepare("SELECT COUNT(*) n FROM cards WHERE parent_card_id=? AND visibility!='deleted'");
      const zone = actor.timezone || 'UTC';
      let today: string;
      try { today = (globalThis as any).Temporal.Now.plainDateISO(zone).toString(); } catch { today = utcDay(now()); }
      const ctx: SearchCtx = {
        status: (c) => derivedStatus(c, openOf(c.id)),
        personalTags: (id) => personal.get(id) ?? [],
        subCount: (id) => (subs.get(id) as { n: number }).n,
        todayDay: today,
        sprints: rowsOf(db, 'SELECT id, config_id, start_day, end_day FROM sprints'),
        now: now(),
      };
      const match = compileSearch(input.tokens ?? [], !!input.forceOr, ctx);
      const titles = new Map<string, string | null>();
      const deckStmt = db.prepare('SELECT title FROM decks WHERE id=?');
      const deckTitle = (id: string) => { if (!titles.has(id)) titles.set(id, (deckStmt.get(id) as { title: string } | undefined)?.title ?? null); return titles.get(id)!; };
      const seqStmt = db.prepare('SELECT seq FROM cards WHERE id=?');
      const seqOf = (id: string) => (seqStmt.get(id) as { seq: number } | undefined)?.seq ?? null;
      const items: unknown[] = [];
      let skipped = 0;
      let hasMore = false;
      const budget = new ResultBudget();
      const deadline = Date.now() + MCP_LIMITS.searchMs;
      let scanned = 0;
      let timedOut = false;
      // Streamed: only the page is kept; stops at the result cap or the time budget (hasMore; timedOut asks for a narrower search).
      for (const r of db.prepare(`SELECT ${CARD_SELECT} FROM cards WHERE ${where.join(' AND ')} ORDER BY ${titleFirst}cards.last_updated_at DESC, cards.seq DESC`)
        .iterate(...(args as any[]), ...orderArgs) as Iterable<Record<string, unknown>>) {
        if (++scanned % 256 === 0 && Date.now() > deadline) { hasMore = timedOut = true; break; }
        const card = toCamel<Card>(r);
        if (!match(card)) continue;
        if (skipped < input.offset) { skipped++; continue; }
        if (items.length === input.limit) { hasMore = true; break; }
        const sn = words.length && !input.includeContent ? snippet(card) : null;
        const open = openOf(card.id);
        const flow = derivedStatus(card, open);
        // brief: what it takes to pick a task; every tool takes the number (seq) where it takes a task id.
        const item = input.fields === 'all'
          ? { ...compactCard(card, open, !!input.includeContent), ...(sn ? { snippet: sn } : {}) }
          : lean({
            seq: card.seq, title: titleOf(card.content), status: card.status, workflowStatus: flow === card.status || flow === 'unassigned' ? null : flow,
            list: card.deckId ? deckTitle(card.deckId) : null, changed: utcDay(card.lastUpdatedAt), parent: card.parentCardId ? seqOf(card.parentCardId) : null,
            snippet: sn, ...(input.includeContent ? { content: card.content } : {}),
          });
        if (!budget.take(item)) { hasMore = true; break; }
        items.push(item);
      }
      return { items, hasMore, ...(timedOut ? { timedOut: true } : {}) };
    },
  },
  get_card: {
    description: 'One task in one read: its full content, list, open threads, subtasks (number, title, status) and its latest comments, newest first (comments: how many, 0 for none; get_comments has them all).',
    schema: z.object({ cardId: cardRef, comments: z.number().int().min(0).max(50).default(5).describe('Latest comment entries to include.') }),
    run({ db, actor }, { cardId, comments }) {
      const card = resolveCard(db, actor, cardId);
      const deck = card.deckId ? db.prepare('SELECT id, title, project_id projectId FROM decks WHERE id=?').get(card.deckId) : null;
      const openThreads = rowsOf(db, 'SELECT id, context, creator_id, created_at FROM resolvables WHERE card_id=? AND is_closed=0 ORDER BY created_at LIMIT ?', card.id, MCP_LIMITS.openThreads);
      const subCards = (db.prepare(`SELECT id, seq, status, substr(content, 1, 300) c FROM cards WHERE parent_card_id=? AND visibility!='deleted' ORDER BY sort_index, seq LIMIT 500`).all(card.id) as { id: string; seq: number; status: string; c: string }[])
        .map((r) => ({ id: r.id, seq: r.seq, title: titleOf(r.c), status: r.status }));
      const recentComments = comments ? (db.prepare(`SELECT e.id, e.resolvable_id threadId, r.context kind, r.is_closed closed, u.name author, e.created_at at, ${cutSql('e.content', 'content')}
          FROM resolvable_entries e JOIN resolvables r ON r.id=e.resolvable_id LEFT JOIN users u ON u.id=e.author_id
          WHERE r.card_id=? ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?`).all(card.id, comments) as Record<string, unknown>[])
        .map((e) => { const { at, closed, ...rest } = foldCut(toCamel(e)) as any; return { ...rest, at: new Date(at).toISOString().slice(0, 16), ...(closed ? { closed: true } : {}) }; }) : [];
      return { ...compactCard(card, openContextsOf(db, card.id), true), creatorId: card.creatorId, createdAt: card.createdAt, deck, openThreads, subCards, recentComments };
    },
  },
  get_comments: {
    description: 'Conversation threads (comments, blocks, reviews) on a task with their entries, newest thread first.',
    schema: z.object({ cardId: cardRef, includeResolved: z.boolean().default(true), limit: limit(20) }),
    run({ db, actor }, input) {
      const card = resolveCard(db, actor, input.cardId);
      // Bounded before loading: entry text is cut in SQL, entries per call are capped, and loading stops once the
      // result is full (hasMore: ask again with a smaller limit, or read one thread's card in the app).
      const threads = rowsOf(db, `SELECT id, context, creator_id, is_closed, closed_at, closed_by, created_at FROM resolvables WHERE card_id=?${input.includeResolved ? '' : ' AND is_closed=0'} ORDER BY created_at DESC, rowid DESC LIMIT ?`, card.id, input.limit);
      const entries = db.prepare(`SELECT id, author_id, ${cutSql('content', 'content')}, created_at, last_changed_at FROM resolvable_entries WHERE resolvable_id=? ORDER BY created_at, rowid LIMIT ?`);
      const budget = new ResultBudget();
      let left: number = MCP_LIMITS.entriesPerCall;
      let hasMore = false;
      const items: unknown[] = [];
      for (const t of threads) {
        if (left <= 0 || !budget.take(t)) { hasMore = true; break; }
        const list: unknown[] = [];
        for (const e of entries.iterate(t.id, left + 1) as Iterable<Record<string, unknown>>) {
          const row = foldCut(toCamel(e));
          if (left <= 0 || !budget.take(row)) { hasMore = true; break; }
          list.push(row);
          left--;
        }
        items.push({ ...t, entries: list });
        if (hasMore) break;
      }
      return { cardId: card.id, items, hasMore };
    },
  },
  get_card_history: {
    description: 'Changes made to a task, newest first. hasText: get_card_version has that version\'s text and diff. truncated: get_card_version has the whole change.',
    schema: z.object({ cardId: cardRef, limit: limit() }),
    run({ db, actor }, input) {
      const card = resolveCard(db, actor, input.cardId);
      // A change list too long to load whole (a long title) comes back as changes: null, truncated: true.
      const budget = new ResultBudget();
      const items: unknown[] = [];
      let hasMore = false;
      for (const r of db.prepare(`SELECT version, changer_id, at,
          CASE WHEN length(changes_json) <= ${MCP_LIMITS.textChars} THEN changes_json END changes_json, length(changes_json) > ${MCP_LIMITS.textChars} changes_cut,
          EXISTS(SELECT 1 FROM card_texts t WHERE t.card_id=card_history.card_id AND t.version=card_history.version) has_text
          FROM card_history WHERE card_id=? ORDER BY version DESC LIMIT ?`)
        .iterate(card.id, input.limit) as Iterable<Record<string, unknown>>) {
        const { hasText, ...rest } = foldCut(toCamel(r));
        const row = hasText ? { ...rest, hasText: true } : rest;
        if (!budget.take(row)) { hasMore = true; break; }
        items.push(row);
      }
      return { cardId: card.id, items, hasMore };
    },
  },
  get_card_version: {
    description: 'One history version in full: its whole change list (lore field values before and after in changes[].values), and for a version with hasText the task or lore text as that edit left it plus what it changed (a line diff against the kept text before it). To bring a text back, send its content to update_card.',
    schema: z.object({ cardId: cardRef, version: z.number().int().describe('A version from get_card_history.') }),
    run({ db, actor }, input) {
      const card = resolveCard(db, actor, input.cardId);
      const h = db.prepare('SELECT changer_id changerId, at, changes_json j FROM card_history WHERE card_id=? AND version=?').get(card.id, input.version) as { changerId: string; at: number; j: string } | undefined;
      if (!h) throw notFound();
      const t = textAt(db, card.id, input.version);
      return {
        cardId: card.id, version: input.version, changerId: h.changerId, at: h.at, changes: JSON.parse(h.j),
        ...(t ? { diff: t.before === null ? null : unifiedDiff(t.before, t.content), content: t.content } : {}),
      };
    },
  },
  list_conversations: {
    description: 'Threads you take part in, most recently active first, with their unseen entry counts.',
    schema: z.object({ includeResolved: z.boolean().default(false), limit: limit() }),
    run({ db, actor }, input) {
      const scope = cardVisibleSql(db, actor, [...visibleProjectIds(db, actor)], 'c');
      // Only the start of the card text is loaded: enough for its title line.
      const rows = rowsOf(db, `SELECT r.id, r.card_id, r.context, r.is_closed, r.latest_entry_at, n.unseen_entry_count, c.seq card_seq, substr(c.content, 1, ${MCP_LIMITS.textChars}) card_content
        FROM resolvable_notifications n JOIN resolvables r ON r.id=n.resolvable_id JOIN cards c ON c.id=r.card_id
        WHERE n.user_id=? AND n.is_participating=1${input.includeResolved ? '' : ' AND r.is_closed=0'} AND ${scope.sql}
        ORDER BY r.latest_entry_at DESC LIMIT ?`, actor.id, ...scope.args, input.limit);
      return { items: rows.map(({ cardContent, ...r }) => ({ ...r, cardTitle: titleOf(String(cardContent)) })) };
    },
  },
  search_comments: {
    description: 'Comment entries containing a text, newest first.',
    schema: z.object({ text: z.string().min(1).max(200), cardId: cardRef.optional(), limit: limit() }),
    run({ db, actor }, input) {
      const scope = cardVisibleSql(db, actor, [...visibleProjectIds(db, actor)], 'c');
      const card = input.cardId ? resolveCard(db, actor, input.cardId) : null;
      const budget = new ResultBudget();
      const items: unknown[] = [];
      let hasMore = false;
      for (const r of db.prepare(`SELECT e.id, e.resolvable_id thread_id, e.author_id, ${cutSql('e.content', 'content')}, e.created_at, r.card_id, c.seq card_seq
        FROM resolvable_entries e JOIN resolvables r ON r.id=e.resolvable_id JOIN cards c ON c.id=r.card_id
        WHERE e.content LIKE ? ESCAPE '\\' AND ${scope.sql}${card ? ' AND c.id=?' : ''}
        ORDER BY e.created_at DESC LIMIT ?`).iterate(likeOf(input.text), ...(scope.args as any[]), ...(card ? [card.id] : []), input.limit) as Iterable<Record<string, unknown>>) {
        const row = foldCut(toCamel(r));
        if (!budget.take(row)) { hasMore = true; break; }
        items.push(row);
      }
      return { items, hasMore };
    },
  },
  list_hand: {
    description: "Tasks in your Hand (or another member's), in order.",
    schema: z.object({ userId: z.string().optional() }),
    run({ db, actor }, { userId }) {
      return { items: handCards(db, actor, userId ?? actor.id).map((c) => compactCard(c, openContextsOf(db, c.id))) };
    },
  },
  list_milestones: {
    description: 'Milestones you can see.',
    schema: z.object({}),
    run(c) {
      const r = query(c, [{ milestones: ['accountSeq', 'name', 'date', 'startDate', 'color', 'isGlobal', 'isPinned', 'projectIds'] }]);
      return { items: (r._root.milestones as string[]).map((id) => r.milestones?.[id]) };
    },
  },
  list_runs: {
    description: 'Runs (sprints) you can see, with their run config name.',
    schema: z.object({ includeFinished: z.boolean().default(false) }),
    run(c, { includeFinished }) {
      const r = query(c, [{ sprints: ['configId', 'label', 'runNr', 'startDay', 'endDay', 'isFinished'] }, { sprintConfigs: ['name', 'isArchived'] }]);
      const items = (r._root.sprints as string[]).map((id) => r.sprints?.[id])
        .filter((s: any) => includeFinished || !s.isFinished)
        .map((s: any) => ({ ...s, configName: r.sprintConfigs?.[s.configId]?.name ?? null }));
      return { items };
    },
  },
  list_members: {
    description: 'People in the workspace (ids for owners, mentions and Hands).',
    schema: z.object({}),
    run(c) {
      const r = query(c, [{ users: ['name', 'role', 'kind'] }]);
      return { items: (r._root.users as string[]).map((id) => r.users?.[id]).filter((u: any) => u.role && u.kind !== 'service').map(({ kind: _k, ...u }: any) => u) };
    },
  },
  list_assets: {
    description: 'The Assets library: pictures, 3D models, maps and concepts Questlog keeps per project, with where each came from. pictureUrl needs a signed-in session.',
    schema: z.object({ projectId: z.string().optional() }),
    run({ db, actor }, { projectId }) {
      const vis = [...visibleProjectIds(db, actor)].filter((p) => !projectId || p === projectId);
      if (!vis.length) return { items: [] };
      const rows = db.prepare(`SELECT id, project_id, title, kind, for_tag, source, link_json, picture_id, model_id FROM assets
        WHERE project_id IN (${marks(vis.length)}) ORDER BY created_at DESC LIMIT 3000`).all(...vis) as Record<string, any>[];
      return {
        items: rows.map((r) => ({
          id: r.id, projectId: r.project_id, title: r.title, kind: r.kind, for: r.for_tag ?? null, source: r.source,
          link: r.link_json ? JSON.parse(r.link_json) : null, hasPicture: !!r.picture_id, hasModel: !!r.model_id,
          pictureUrl: r.picture_id ? `/api/assets/${r.id}/picture` : null,
        })),
      };
    },
  },

  // ---- writes ----
  create_card: {
    description: 'Create a task in a list.',
    schema: newCard,
    run(c, input) {
      const [r] = c.run([{ name: 'cards/create', payload: input }]);
      return { id: r.id, seq: r.accountSeq };
    },
  },
  create_cards: {
    description: `Create up to ${MCP_LIMITS.createCards} tasks at once: all or none.`,
    schema: z.object({ cards: z.array(newCard).min(1).max(MCP_LIMITS.createCards) }),
    run(c, { cards }) {
      return { items: c.run(cards.map((p: unknown) => ({ name: 'cards/create', payload: p }))).map((r) => ({ id: r.id, seq: r.accountSeq })) };
    },
  },
  update_card: {
    description: 'Change a task. Content replaces the whole task text (first line is the title).',
    schema: z.object({
      cardId: cardRef,
      content: z.string().min(1).max(200_000).optional(),
      contentVersion: z.number().int().optional().describe('Fails with a conflict if the content changed since this version.'),
      masterTags: cardFields.masterTags,
      dueDate: cardFields.dueDate,
      parentCardId: cardFields.parentCardId,
      isDoc: z.boolean().optional(),
      ...cardChanges,
    }),
    run(c, { cardId, ...patch }) {
      const card = resolveCard(c.db, c.actor, cardId);
      if (Object.values(patch).every((v) => v === undefined)) throw new AppError(400, 'nothing_to_change');
      const contentVersion = patch.content !== undefined ? (patch.contentVersion ?? card.contentVersion) : undefined;
      c.run([{ name: 'cards/update', payload: { id: card.id, ...patch, contentVersion } }]);
      return { id: card.id };
    },
  },
  update_cards: {
    description: 'Apply the same change to several tasks: all or none.',
    schema: z.object({
      cardIds: z.array(cardRef).min(1).max(MCP_LIMITS.listMax),
      addTags: z.array(z.string()).max(100).optional(),
      removeTags: z.array(z.string()).max(100).optional(),
      ...cardChanges,
    }),
    run(c, { cardIds, addTags, removeTags, ...patch }) {
      const ids = [...new Set(cardIds.map((ref: string) => resolveCard(c.db, c.actor, ref).id))];
      c.run([{ name: 'cards/bulkUpdate', payload: { ids, ...patch, addMasterTags: addTags, removeMasterTags: removeTags } }]);
      return { ids };
    },
  },
  add_comment: {
    description: 'Reply in a thread (threadId), or start a new thread on a task: a comment, a block or a review request. status also sets the task\'s status in the same step.',
    schema: z.object({
      cardId: cardRef,
      content: z.string().trim().min(1).max(100_000),
      threadId: z.string().optional().describe('Reply to this thread.'),
      kind: z.enum(['comment', 'block', 'review']).default('comment').describe('Kind of a new thread.'),
      status: z.enum(['not_started', 'started', 'done']).optional().describe('Also set the task to this status.'),
    }),
    run(c, input) {
      const card = resolveCard(c.db, c.actor, input.cardId);
      const setStatus = input.status && input.status !== card.status ? [{ name: 'cards/update', payload: { id: card.id, status: input.status } }] : [];
      if (input.threadId) {
        const t = c.db.prepare('SELECT card_id FROM resolvables WHERE id=?').get(input.threadId) as { card_id: string } | undefined;
        if (!t || t.card_id !== card.id) throw notFound();
        const [r] = c.run([{ name: 'resolvables/comment', payload: { resolvableId: input.threadId, content: input.content } }, ...setStatus]);
        return { threadId: input.threadId, commentId: r.id };
      }
      const [r] = c.run([{ name: 'resolvables/create', payload: { cardId: card.id, context: input.kind, content: input.content } }, ...setStatus]);
      return { threadId: r.id, commentId: r.entryId };
    },
  },
  update_comment: {
    description: 'Edit one of your own comments.',
    schema: z.object({ commentId: z.string(), content: z.string().trim().min(1).max(100_000) }),
    run(c, input) {
      c.run([{ name: 'resolvables/editEntry', payload: { entryId: input.commentId, content: input.content } }]);
      return { commentId: input.commentId };
    },
  },
  set_thread_resolved: {
    description: 'Resolve (close) a thread. Resolved threads cannot be reopened. markCardDone also completes the task (review threads).',
    schema: z.object({ threadId: z.string(), resolved: z.literal(true), markCardDone: z.boolean().optional() }),
    run(c, input) {
      const [r] = c.run([{ name: 'resolvables/close', payload: { id: input.threadId, markCardDone: input.markCardDone } }]);
      return { threadId: input.threadId, cardId: r.cardId };
    },
  },
  set_thread_participation: {
    description: 'Join or leave a thread (leaving stops its notifications for you).',
    schema: z.object({ threadId: z.string(), participating: z.boolean() }),
    run(c, input) {
      c.run([{ name: 'resolvables/setParticipation', payload: { resolvableId: input.threadId, isParticipating: input.participating } }]);
      return { threadId: input.threadId };
    },
  },
  add_to_hand: {
    description: 'Put tasks in your Hand, at the end or at a slot (1 = first).',
    schema: z.object({ cardIds: z.array(cardRef).min(1).max(MCP_LIMITS.listMax), slot: z.number().int().min(1).optional() }),
    run(c, input) {
      const ids = input.cardIds.map((ref: string) => resolveCard(c.db, c.actor, ref).id);
      c.run([{ name: 'handQueue/addCards', payload: { cardIds: ids, userId: c.actor.id, slot: input.slot } }]);
      return { ids };
    },
  },
  remove_from_hand: {
    description: 'Take tasks out of your Hand.',
    schema: z.object({ cardIds: z.array(cardRef).min(1).max(MCP_LIMITS.listMax) }),
    run(c, input) {
      const ids = input.cardIds.map((ref: string) => resolveCard(c.db, c.actor, ref).id);
      c.run([{ name: 'handQueue/removeCards', payload: { cardIds: ids, userId: c.actor.id } }]);
      return { ids };
    },
  },
  move_in_hand: {
    description: 'Move a task of your Hand to a slot (1 = first).',
    schema: z.object({ cardId: cardRef, slot: z.number().int().min(1) }),
    run(c, input) {
      const card = resolveCard(c.db, c.actor, input.cardId);
      const order = handCards(c.db, c.actor, c.actor.id).map((x) => x.id);
      if (!order.includes(card.id)) throw new AppError(404, 'not_in_hand');
      const rest = order.filter((id) => id !== card.id);
      rest.splice(Math.min(input.slot - 1, rest.length), 0, card.id);
      c.run([{ name: 'handQueue/reorder', payload: { userId: c.actor.id, cardIds: rest } }]);
      return { ids: rest };
    },
  },
  create_deck: {
    description: 'Create a list in a project.',
    schema: z.object({ projectId: z.string(), title: z.string().trim().min(1).max(200), spaceId: z.number().int().positive().optional() }),
    run(c, input) {
      const [r] = c.run([{ name: 'decks/create', payload: input }]);
      return { id: r.id };
    },
  },
  create_milestone: {
    description: 'Create a milestone for some projects (or a global one).',
    schema: z.object(milestoneFields),
    run(c, input) {
      const payload = {
        name: input.name, date: input.date ?? null, startDate: input.startDate ?? null, color: input.color ?? colors[0],
        isGlobal: input.isGlobal ?? false, projectIds: input.projectIds ?? [],
      };
      const [r] = c.run([{ name: 'milestones/create', payload }]);
      return { id: r.id, seq: r.accountSeq };
    },
  },
  update_milestone: {
    description: 'Change a milestone; fields left out keep their value.',
    schema: z.object({ milestoneId: z.string(), ...milestoneFields, name: milestoneFields.name.optional() }),
    run(c, { milestoneId, ...input }) {
      // Same rule as the milestones the actor can read (query.ts milestoneVisible); the command checks the right to manage.
      const m = visibleMilestone(c, milestoneId);
      const payload = {
        id: milestoneId, name: input.name ?? m.name, date: input.date === undefined ? m.date : input.date,
        startDate: input.startDate === undefined ? m.startDate : input.startDate, color: input.color ?? m.color,
        isGlobal: input.isGlobal ?? m.isGlobal, projectIds: input.projectIds ?? m.projectIds,
      };
      c.run([{ name: 'milestones/update', payload }]);
      return { id: milestoneId };
    },
  },
  create_project: {
    description: 'Create a project. Needs an admin-role write token whose user may create projects. A template adds its lists and starter tasks.',
    schema: z.object({
      name: z.string().trim().min(1).max(200),
      visibility: z.enum(['full', 'limited']).optional().describe('limited: only people given access see it (plan feature).'),
      template: z.enum(TEMPLATE_IDS as [string, ...string[]]).optional().describe('Start from a project template.'),
    }),
    run(c, input) {
      const [r] = c.run([{ name: 'projects/create', payload: input }]);
      const p = c.db.prepare('SELECT seq FROM projects WHERE id=?').get(r.id) as { seq: number };
      return { id: r.id, seq: p.seq };
    },
  },
  delete_cards: {
    description: `Delete up to ${MCP_LIMITS.deleteCards} tasks at once, all or none. A soft delete: they move to Archive (deleted tasks) in the workspace menu and can be restored there. Needs a token created with "May delete".`,
    schema: z.object({ cardIds: z.array(cardRef).min(1).max(MCP_LIMITS.deleteCards) }),
    run(c, { cardIds }) {
      assertMayDelete(c);
      // A refusal names the task it was about: `cardId` as the caller wrote it.
      const named = (ref: string, e: unknown) => (e instanceof AppError ? new AppError(e.status, e.code, { ...(e.data as object | undefined), cardId: ref }) : e);
      const refOf = new Map<string, string>();
      for (const ref of cardIds as string[]) {
        try { const { id } = resolveCard(c.db, c.actor, ref); if (!refOf.has(id)) refOf.set(id, ref); } catch (e) { throw named(ref, e); }
      }
      const ids = [...refOf.keys()];
      try {
        c.run(ids.map((id) => ({ name: 'cards/update', payload: { id, visibility: 'deleted' } })));
      } catch (e) {
        const step = (e as { step?: number }).step;
        throw step === undefined ? e : named(refOf.get(ids[step])!, e);
      }
      return { ids };
    },
  },
  delete_deck: {
    description: 'Delete a list. The list itself is removed for good and cannot be restored; its tasks move to Archive (deleted tasks) and can be restored from there. Needs confirm: true and a token created with "May delete".',
    schema: z.object({ deckId: z.string(), confirm: z.literal(true).describe('Must be true: deleting a list cannot be undone.') }),
    run(c, { deckId }) {
      assertMayDelete(c);
      const d = deckRow(c.db, deckId);
      if (!d || !visibleProjectIds(c.db, c.actor).has(d.projectId as string)) throw notFound();
      c.run([{ name: 'decks/delete', payload: { id: deckId } }]);
      return { id: deckId };
    },
  },
  delete_milestone: {
    description: 'Delete a milestone for good; it cannot be restored. Its tasks stay where they are and only lose the milestone. Needs confirm: true and a token created with "May delete".',
    schema: z.object({ milestoneId: z.string(), confirm: z.literal(true).describe('Must be true: deleting a milestone cannot be undone.') }),
    run(c, { milestoneId }) {
      assertMayDelete(c);
      visibleMilestone(c, milestoneId);
      c.run([{ name: 'milestones/delete', payload: { id: milestoneId } }]);
      return { id: milestoneId };
    },
  },
  track_time: {
    description: 'Start or stop your timer on a task (starting also starts the task).',
    schema: z.object({ cardId: cardRef, action: z.enum(['start', 'stop']) }),
    run(c, input) {
      const card = resolveCard(c.db, c.actor, input.cardId);
      if (input.action === 'start') {
        const [r] = c.run([{ name: 'timeTracking/start', payload: { userId: c.actor.id, cardId: card.id } }]);
        return { segmentId: r.id };
      }
      const seg = c.db.prepare('SELECT id FROM time_segments WHERE user_id=? AND card_id=? AND duration_ms IS NULL').get(c.actor.id, card.id) as { id: string } | undefined;
      if (!seg) throw new AppError(409, 'not_running');
      c.run([{ name: 'timeTracking/stop', payload: { id: seg.id } }]);
      return { segmentId: seg.id };
    },
  },
  log_time: {
    description: 'Book time already spent on a task (by default ending now).',
    schema: z.object({
      cardId: cardRef,
      minutes: z.number().int().min(1).max(24 * 60),
      startedAt: z.iso.datetime({ offset: true }).optional().describe('ISO 8601 start time.'),
      userId: z.string().optional().describe("Book it for someone else (project managers only)."),
    }),
    run(c, input) {
      const card = resolveCard(c.db, c.actor, input.cardId);
      const durationInMs = input.minutes * 60_000;
      const startedAt = input.startedAt ? Date.parse(input.startedAt) : now() - durationInMs;
      const [r] = c.run([{ name: 'timeTracking/create', payload: { cardId: card.id, userId: input.userId ?? c.actor.id, startedAt, durationInMs } }]);
      return { segmentId: r.id };
    },
  },

  // ---- vision boards ----
  get_vision_board: {
    description: "A task's vision board: its nodes (tasks, notes, frames, ...) with positions and sizes, and its lines. "
      + 'Positions are board pixels, x to the right and y down; parent is the frame a node sits in.',
    schema: z.object({ cardId: cardRef.describe('The task the board belongs to: id or number.') }),
    run(c, { cardId }) {
      const b = hostBoard(c, cardId, 'view');
      if (!b) return { board: null };
      const { nodes, edges } = boardOf(c.db, b.id);
      const items = nodes.map((n) => {
        const out: Record<string, unknown> = { id: n.id, type: n.type, x: n.pos.x, y: n.pos.y, w: n.pos.w, h: n.pos.h, parent: n.pos.parent };
        if (n.color) out.color = n.color;
        if (n.type === 'card') {
          try {
            const t = resolveCard(c.db, c.actor, String(n.value.id));
            out.task = { id: t.id, seq: t.seq, title: titleOf(t.content) };
          } catch { out.task = null; }
        }
        const text = n.type === 'text' ? n.value.content : n.value.label;
        if (typeof text === 'string' && text) out.text = text;
        return out;
      });
      return {
        board: { id: b.id, state: b.state, canEdit: b.level === 'edit' },
        items,
        edges: edges.map((e) => ({ id: e.id, from: e.value.source.nodeId, to: e.value.target.nodeId, fromSide: e.value.source.side,
          toSide: e.value.target.side, ...(e.label ? { label: e.label } : {}), ...(e.value.kind ? { kind: e.value.kind } : {}) })),
      };
    },
  },
  edit_vision_board: {
    description: "Change a task's vision board, all or nothing, as you would by hand (people with it open see it at once). "
      + 'Ops: add_task places a task card (at x,y, else beside the last placed node); move sets a node\'s position (and size); '
      + 'remove takes a node off the board (the task itself stays) with its lines; add_line joins two nodes; remove_line removes one. '
      + 'A node dropped fully inside a frame goes into it. Makes the board if the task has none.',
    schema: z.object({
      cardId: cardRef.describe('The task the board belongs to: id or number.'),
      ops: z.array(z.discriminatedUnion('op', [
        z.object({ op: z.literal('add_task'), taskId: cardRef, x: z.number().finite().optional(), y: z.number().finite().optional() }),
        z.object({ op: z.literal('move'), nodeId: z.string(), x: z.number().finite(), y: z.number().finite(),
          w: z.number().finite().positive().optional(), h: z.number().finite().positive().optional() }),
        z.object({ op: z.literal('remove'), nodeId: z.string() }),
        z.object({ op: z.literal('add_line'), from: z.string().describe('Node id.'), to: z.string().describe('Node id.'),
          label: z.string().max(200).optional(), fromSide: z.enum(SIDES).default('right'), toSide: z.enum(SIDES).default('left') }),
        z.object({ op: z.literal('remove_line'), lineId: z.string() }),
      ])).min(1).max(MCP_LIMITS.boardOps),
    }),
    run(c, { cardId, ops }) {
      if (!c.actor.scopes.includes('write')) throw new AppError(403, 'missing_scope', { requiredScope: 'write' });
      let b = hostBoard(c, cardId, 'edit');
      // A task with no board: the ops are checked against an empty one, and the board is made only once they hold.
      const { nodes, edges } = b ? boardOf(c.db, b.id) : { nodes: [], edges: [] };
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const lines = new Map(edges.map((e) => [e.id, e]));
      const node = (id: string) => byId.get(id) ?? (() => { throw new AppError(404, 'unknown_node', { id }); })();
      const added: string[] = [], moved = new Set<string>(), removed = new Set<string>(), newLines: string[] = [], goneLines = new Set<string>();
      let last: BoardNode | null = nodes[nodes.length - 1] ?? null;
      const place = (n: BoardNode) => { n.pos.parent = containerAt([...byId.values()], n.pos, n.id); };
      for (const o of ops) {
        if (o.op === 'add_task') {
          const t = resolveCard(c.db, c.actor, o.taskId);
          const size = DEFAULT_SIZE.card;
          const at = o.x !== undefined && o.y !== undefined ? { x: snap(o.x), y: snap(o.y) } : spotBeside([...byId.values()], last?.pos ?? { x: 0, y: 0, w: 0, h: 0 }, size);
          const n: BoardNode = { id: newId(), type: 'card', value: { id: t.id, mode: 'mini' }, pos: { ...at, ...size, parent: null } };
          byId.set(n.id, n);
          place(n);
          added.push(n.id);
          last = n;
        } else if (o.op === 'move') {
          const n = node(o.nodeId);
          const dx = snap(o.x) - n.pos.x, dy = snap(o.y) - n.pos.y;
          n.pos = { ...n.pos, x: snap(o.x), y: snap(o.y), w: o.w ?? n.pos.w, h: o.h ?? n.pos.h };
          // A frame takes what is in it along, as a drag in the app does.
          if (n.type === 'container' && (dx || dy)) {
            const inside = new Set([n.id]);
            for (let grew = true; grew;) {
              grew = false;
              for (const m of byId.values()) {
                if (inside.has(m.id) || !m.pos.parent || !inside.has(m.pos.parent)) continue;
                inside.add(m.id);
                m.pos = { ...m.pos, x: m.pos.x + dx, y: m.pos.y + dy };
                moved.add(m.id);
                grew = true;
              }
            }
          }
          place(n);
          moved.add(n.id);
          last = n;
        } else if (o.op === 'remove') {
          node(o.nodeId);
          byId.delete(o.nodeId);
          removed.add(o.nodeId);
          for (const n of byId.values()) if (n.pos.parent === o.nodeId) { n.pos = { ...n.pos, parent: null }; moved.add(n.id); }
          for (const [id, e] of lines) if (e.value.source.nodeId === o.nodeId || e.value.target.nodeId === o.nodeId) { lines.delete(id); goneLines.add(id); }
        } else if (o.op === 'add_line') {
          node(o.from); node(o.to);
          const e: BoardEdge = { id: newId(), value: { source: { nodeId: o.from, side: o.fromSide }, target: { nodeId: o.to, side: o.toSide } }, ...(o.label ? { label: o.label } : {}) };
          lines.set(e.id, e);
          newLines.push(e.id);
        } else {
          if (!lines.delete(o.lineId)) throw new AppError(404, 'unknown_line', { id: o.lineId });
          goneLines.add(o.lineId);
        }
      }
      if (!b) {
        c.run([{ name: 'visionBoard/createBoard', payload: { cardId: resolveCard(c.db, c.actor, cardId).id } }]);
        b = hostBoard(c, cardId, 'edit')!;
      }
      boardHooks.edit(b.id, (doc) => {
        const yn = doc.getMap<Y.Map<unknown>>('nodes'), ye = doc.getMap<Y.Map<unknown>>('edges');
        for (const id of goneLines) ye.delete(id);
        for (const id of removed) yn.delete(id);
        for (const id of added) {
          const n = byId.get(id);
          if (!n) continue; // added, then removed in the same call
          const m = new Y.Map<unknown>();
          m.set('type', n.type); m.set('value', n.value); m.set('pos', n.pos);
          yn.set(id, m);
        }
        for (const id of moved) if (!added.includes(id)) yn.get(id)?.set('pos', byId.get(id)!.pos);
        for (const id of newLines) {
          const e = lines.get(id);
          if (!e) continue;
          const m = new Y.Map<unknown>();
          m.set('value', e.value);
          if (e.label) m.set('label', e.label);
          ye.set(id, m);
        }
      });
      return { boardId: b.id, added: added.filter((id) => byId.has(id)), lines: newLines.filter((id) => lines.has(id)) };
    },
  },
};

export const MCP_TOOL_NAMES: readonly string[] = Object.keys(TOOLS);

const toolList = Object.entries(TOOLS).map(([name, t]) => {
  const { $schema: _s, ...inputSchema } = z.toJSONSchema(t.schema, { io: 'input' }) as Record<string, unknown>;
  return { name, description: t.description, inputSchema };
});

// ---------------------------------------------------------------------------------------------------------------
// Results

/** JSON text of a result, at most MCP_LIMITS.resultBytes: list items are dropped from the end, then long strings cut. */
export function capResult(value: unknown, max: number = MCP_LIMITS.resultBytes): string {
  const fits = (s: string) => Buffer.byteLength(s) <= max;
  const s = JSON.stringify(value ?? {});
  if (fits(s)) return s;
  const v = value as Record<string, unknown>;
  if (v && Array.isArray(v.items)) {
    let lo = 0, hi = v.items.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(JSON.stringify({ ...v, items: v.items.slice(0, mid), truncated: true }))) lo = mid; else hi = mid - 1;
    }
    if (lo > 0) return JSON.stringify({ ...v, items: v.items.slice(0, lo), hasMore: true, truncated: true });
  }
  for (const cut of [8000, 2000, 500, 100]) {
    const out = JSON.stringify({ ...shorten(value, cut) as object, truncated: true });
    if (fits(out)) return out;
  }
  return JSON.stringify({ truncated: true, error: 'result_too_large' });
}
function shorten(v: unknown, cut: number): unknown {
  if (typeof v === 'string') return v.length > cut ? `${v.slice(0, cut)}… [truncated]` : v;
  if (Array.isArray(v)) return v.map((x) => shorten(x, cut));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, cut)]));
  return v;
}

const errorText = (e: unknown): string => {
  if (e instanceof AppError) return JSON.stringify(e.data === undefined ? { error: e.code } : { error: e.code, data: e.data });
  if (e instanceof z.ZodError) {
    return JSON.stringify({ error: 'invalid_arguments', issues: e.issues.slice(0, 20).map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`) });
  }
  console.error('[jt] mcp tool failed', String((e as Error)?.message ?? e));
  return JSON.stringify({ error: 'internal' });
};

// ---------------------------------------------------------------------------------------------------------------
// Protocol

type Json = Record<string, unknown>;
const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export interface McpResponse { status: number; body?: unknown }

export class McpServer {
  private burst = new BurstLimiter(MCP_LIMITS.burst, MCP_LIMITS.refillPerSec);
  private authFails = new BurstLimiter(MCP_LIMITS.authFailBurst, MCP_LIMITS.authFailPerSec);

  constructor(private db: Db, private publish: (x: { actionId: string; events: ChangeEvent[] }) => void) {}

  /** A personal token's actor, or 401 (counted per IP: too many failures give 429 before any lookup). */
  private authenticate(ip: string, authorization: string | undefined): Actor {
    const wait = this.authFails.peek(ip);
    if (wait) throw new AppError(429, 'rate_limit', undefined, { 'retry-after': String(wait) });
    try {
      const bearer = bearerOf(authorization);
      if (!bearer || !bearer.startsWith(TOKEN_PREFIX.user)) throw new AppError(401, 'invalid_token');
      return tokenActor(this.db, bearer);
    } catch (e) {
      this.authFails.take(ip);
      if (e instanceof AppError && e.status === 401) throw new AppError(401, e.code, e.data, { 'www-authenticate': 'Bearer realm="mcp"' });
      throw e;
    }
  }

  handle(ip: string, authorization: string | undefined, body: unknown): McpResponse {
    const { db } = this;
    const actor = this.authenticate(ip, authorization);
    const settings = settingsOf(db);
    if (!settings.mcpEnabled) throw new AppError(403, 'mcp_disabled');
    const tokenId = actor.tokenId!;
    const wait = this.burst.take(tokenId);
    if (wait) throw new AppError(429, 'rate_limit', undefined, { 'retry-after': String(wait) });
    const t = now();
    db.prepare(`INSERT INTO mcp_connections (token_id, user_id, created_at, last_used_at) VALUES (?,?,?,?)
      ON CONFLICT(token_id) DO UPDATE SET last_used_at=excluded.last_used_at`).run(tokenId, actor.id, t, t);

    if (Array.isArray(body)) return { status: 200, body: rpcError(null, -32600, 'Batch requests are not supported') };
    const msg = (body && typeof body === 'object' ? body : {}) as Json;
    if (msg.jsonrpc !== '2.0') return { status: 200, body: rpcError(msg.id, -32600, 'Invalid request') };
    // Notifications (no id) and client responses get no body.
    if (msg.id === undefined || typeof msg.method !== 'string') return { status: 202 };
    const id = msg.id;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Json;

    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
        const info = (params.clientInfo && typeof params.clientInfo === 'object' ? params.clientInfo : {}) as Json;
        if (typeof info.name === 'string') db.prepare('UPDATE mcp_connections SET client_name=? WHERE token_id=?').run(info.name.slice(0, 200), tokenId);
        return {
          status: 200,
          body: rpcResult(id, {
            protocolVersion, serverInfo: MCP_SERVER_INFO, capabilities: { tools: {} },
            instructions: 'Questlog: tasks in lists in projects. Some tool names differ from the words in the app: a hero task is a main task, the Hand is the list of active tasks, and a run is a sprint. Call get_context first. Tools act as you, with your token\'s permissions. To recall work: search_cards with text (words, also found in comments) or changedSince, then get_card, which returns the task with its latest comments. To record work: add_comment with status. Fields that are empty are left out of results.',
          }),
        };
      }
      case 'ping':
        return { status: 200, body: rpcResult(id, {}) };
      case 'tools/list':
        return { status: 200, body: rpcResult(id, { tools: toolList }) };
      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string' || !Object.hasOwn(TOOLS, name)) return { status: 200, body: rpcError(id, -32602, `Unknown tool: ${String(name)}`) };
        countCall(db, tokenId, mcpDailyLimit(db, settings.mcpDailyLimit));
        return { status: 200, body: rpcResult(id, this.callTool(actor, TOOLS[name], params.arguments ?? {})) };
      }
      default:
        return { status: 200, body: rpcError(id, -32601, `Method not found: ${msg.method}`) };
    }
  }

  private callTool(actor: Actor, tool: Tool, args: unknown) {
    const ctx: ToolCtx = {
      db: this.db,
      actor,
      run: (calls) => {
        const r = dispatchAll(this.db, actor, calls);
        try {
          this.publish({ actionId: r.actionId, events: r.events });
        } catch (e) {
          console.error('live publish failed', e); // the write is already committed
        }
        return r.payloads as any[];
      },
    };
    try {
      const input = tool.schema.strict().parse(args); // strict: a misspelt argument is an error, not a silent no-op
      return { content: [{ type: 'text', text: capResult(tool.run(ctx, input)) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: errorText(e) }], isError: true };
    }
  }
}

/** MCP usage for the settings page: today's workspace tool calls and connections per member (admins all, others their own). */
export function mcpUsage(db: Db, actor: Actor) {
  const all = can(db, actor, 'account.manage');
  const day = utcDay(now());
  const toolCallsToday = (db.prepare('SELECT count FROM mcp_calls WHERE day=?').get(day) as { count: number } | undefined)?.count ?? 0;
  const connections = (db.prepare(`SELECT m.user_id userId, u.name, MAX(m.last_used_at) lastUsedAt, SUM(m.calls) calls
    FROM mcp_connections m JOIN users u ON u.id=m.user_id ${all ? '' : 'WHERE m.user_id=?'} GROUP BY m.user_id ORDER BY u.name`)
    .all(...(all ? [] : [actor.id])) as { userId: string; name: string; lastUsedAt: number | null; calls: number }[]);
  return { toolCallsToday, connections };
}
