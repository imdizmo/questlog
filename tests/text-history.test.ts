import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { openDb, type Db } from '../server/db';
import { setupWorkspace } from '../server/auth';
import { dispatch } from '../server/dispatch';
import { FIELD_VALUES_CHARS, lightChanges, textAt, TEXT_COALESCE_MS, TEXTS_PER_CARD } from '../server/history';
import { diffHunks, diffWords, unifiedDiff } from '../shared/diff';
import type { User } from '../shared/types';

let db: Db;
let me: User;
let other: User;
let id: string;
const texts = () => db.prepare('SELECT version, changer_id c, content FROM card_texts WHERE card_id=? ORDER BY version').all(id) as { version: number; c: string | null; content: string }[];
const edit = (content: string, u: User = me) => {
  const c = db.prepare('SELECT content_version v FROM cards WHERE id=?').get(id) as { v: number };
  dispatch(db, u, 'cards/update', { id, content, contentVersion: c.v });
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  db = openDb(':memory:');
  me = setupWorkspace(db, { workspaceName: 'W', name: 'O', email: 'o@x.io', password: 'pw' });
  db.prepare("INSERT INTO users (id,email,name,password_hash,disabled,created_at) VALUES ('u2','b@x.io','B','x',0,0)").run();
  db.prepare("INSERT INTO account_roles (user_id, role) VALUES ('u2','admin')").run();
  other = { id: 'u2', email: 'b@x.io', name: 'B', timezone: null, disabled: false, createdAt: 0 };
  const pid = (dispatch(db, me, 'projects/create', { name: 'P' }).payload as any).id;
  const deck = (dispatch(db, me, 'decks/create', { title: 'D', projectId: pid }).payload as any).id;
  id = (dispatch(db, me, 'cards/create', { content: 'Mechanics\none', deckId: deck }).payload as any).id;
});
afterEach(() => { vi.useRealTimers(); });

describe('text history', () => {
  it('keeps the text before the first edit and each edit; quick saves of one person are one version', () => {
    edit('Mechanics\none two');
    expect(texts().map((t) => [t.c, t.content])).toEqual([[null, 'Mechanics\none'], [me.id, 'Mechanics\none two']]);
    vi.advanceTimersByTime(60_000);
    edit('Mechanics\none two three'); // same person, same run: replaces
    expect(texts().map((t) => t.content)).toEqual(['Mechanics\none', 'Mechanics\none two three']);
    edit('Mechanics\nby B', other); // another person: a new version
    vi.advanceTimersByTime(TEXT_COALESCE_MS);
    edit('Mechanics\nlater'); // me again, but B's text is the last one
    edit('Mechanics\nlater still');
    expect(texts().map((t) => t.content)).toEqual(['Mechanics\none', 'Mechanics\none two three', 'Mechanics\nby B', 'Mechanics\nlater still']);
    vi.advanceTimersByTime(TEXT_COALESCE_MS); // the run is over
    edit('Mechanics\nnew run');
    const all = texts();
    expect(all).toHaveLength(5);
    // Each kept text sits on a history row, and reads back with the text before it.
    const last = all[all.length - 1];
    expect(db.prepare('SELECT changes_json j FROM card_history WHERE card_id=? AND version=?').get(id, last.version)).toEqual({ j: '[{"kind":"content"}]' });
    expect(textAt(db, id, last.version)).toMatchObject({ content: 'Mechanics\nnew run', before: 'Mechanics\nlater still', changerId: me.id });
    expect(textAt(db, id, all[0].version)).toMatchObject({ before: null, changerId: null });
    expect(textAt(db, id, 999)).toBeNull();
  });

  it('an update that leaves the text alone keeps nothing; the oldest texts go past the cap', () => {
    dispatch(db, me, 'cards/update', { id, priority: 'a' });
    expect(texts()).toEqual([]);
    for (let i = 0; i < TEXTS_PER_CARD + 5; i++) { edit(`Mechanics\n${i}`); vi.advanceTimersByTime(TEXT_COALESCE_MS); }
    const all = texts();
    expect(all).toHaveLength(TEXTS_PER_CARD);
    expect(all[all.length - 1].content).toBe(`Mechanics\n${TEXTS_PER_CARD + 4}`);
  });
});

describe('lore field history', () => {
  it('keeps each changed field value before and after; lists carry a flag instead; a huge change names the field only', () => {
    const pid = (dispatch(db, me, 'projects/create', { name: 'L' }).payload as any).id;
    const deck = (dispatch(db, me, 'decks/create', { title: 'Lore', projectId: pid }).payload as any).id;
    dispatch(db, me, 'decks/update', { id: deck, deckType: 'doc' });
    const lore = (dispatch(db, me, 'cards/create', { content: 'Ásdís', deckId: deck, isDoc: true }).payload as any).id;
    const last = () => JSON.parse((db.prepare('SELECT changes_json j FROM card_history WHERE card_id=? ORDER BY version DESC LIMIT 1').get(lore) as any).j);
    dispatch(db, me, 'wiki/setEntry', { cardId: lore, fields: { description: 'A smith.' } });
    dispatch(db, me, 'wiki/setEntry', { cardId: lore, fields: { description: 'A smith of the fog.', age: 40 } });
    expect(last()).toEqual([{ kind: 'entry', fields: ['description', 'age'], values: { description: { from: 'A smith.', to: 'A smith of the fog.' }, age: { from: null, to: 40 } } }]);
    expect(lightChanges(last())).toEqual([{ kind: 'entry', fields: ['description', 'age'], hasValues: true }]);
    dispatch(db, me, 'wiki/setEntry', { cardId: lore, fields: { description: 'x'.repeat(FIELD_VALUES_CHARS) } });
    expect(last()).toEqual([{ kind: 'entry', fields: ['description'] }]);
  });
});

describe('diff', () => {
  it('finds changed lines with context, and words inside a line', () => {
    const a = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n');
    const b = ['1', '2', 'three', '4', '5', '6', '7', '8', '9', '10'].join('\n');
    expect(unifiedDiff(a, b, 1)).toBe('@@ -2 +2 @@\n 2\n-3\n+three\n 4\n@@ -9 +9 @@\n 9\n+10');
    expect(diffHunks(a, a)).toEqual([]);
    expect(unifiedDiff('', 'x')).toBe('@@ -1 +1 @@\n-\n+x');
    expect(diffWords('the fog is thick', 'the fog was very thick').filter((o) => o.op !== 'same' && o.text.trim()).map((o) => o.op + o.text)).toEqual(['delis', 'addwas', 'addvery']);
  });
  it('very different long texts fall back to remove-all, add-all', () => {
    const a = Array.from({ length: 1500 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 1500 }, (_, i) => `b${i}`).join('\n');
    const h = diffHunks(a, b);
    expect(h).toHaveLength(1);
    expect(h[0].ops.filter((o) => o.op === 'del')).toHaveLength(1500);
  });
});
