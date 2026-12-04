import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { boardMaps, boardUndo, LOCAL, writePatch } from '../web/src/board/useBoard';
import type { BoardNode } from '../shared/board';

const patch = (p: Partial<Parameters<typeof writePatch>[2]>) => ({ add: [], remove: [], move: [], update: [], addEdges: [], removeEdges: [], ...p });
const note = (id: string): BoardNode => ({ id, type: 'text', value: { content: 'hi' }, pos: { x: 0, y: 0, w: 100, h: 40, parent: null } });

/** Two people on one board: every update of one doc reaches the other. */
function pair() {
  const a = new Y.Doc(), b = new Y.Doc();
  a.on('update', (u, origin) => { if (origin !== 'net') Y.applyUpdate(b, u, 'net'); });
  b.on('update', (u, origin) => { if (origin !== 'net') Y.applyUpdate(a, u, 'net'); });
  return { a, b };
}

describe('board undo', () => {
  it('undoing a placed node removes it', () => {
    const { a, b } = pair();
    const maps = boardMaps(a), um = boardUndo(maps);
    writePatch(a, maps, patch({ add: [note('n1')] }), LOCAL);
    expect(boardMaps(b).nodes.has('n1')).toBe(true);
    um.undo();
    expect(maps.nodes.has('n1')).toBe(false);
    expect(boardMaps(b).nodes.has('n1')).toBe(false);
  });

  it('a placed node that someone else changed since stays, with their change', () => {
    const { a, b } = pair();
    const maps = boardMaps(a), um = boardUndo(maps);
    writePatch(a, maps, patch({ add: [note('n1'), note('n2')] }), LOCAL);
    const theirs = { x: 300, y: 0, w: 100, h: 40, parent: null };
    writePatch(b, boardMaps(b), patch({ move: [{ id: 'n1', pos: theirs }] }), LOCAL);
    um.undo();
    expect(maps.nodes.get('n1')?.get('pos')).toEqual(theirs);
    expect(maps.nodes.has('n2')).toBe(false); // the untouched one goes
    expect(boardMaps(b).nodes.has('n1')).toBe(true);
  });
});
