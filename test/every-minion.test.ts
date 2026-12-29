// #3086: a list of every minion a scheme ever had is thousands of rows, copied on the main thread, and several times a
// second on a busy server. A caller asks for the open ones, one minion or a few columns; one that needs them all says why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
/** src/backup.ts is frozen (CLAUDE.md): its one loop runs when a person writes from the /backup page. */
const FROZEN = new Set(['src/backup.ts']);

/** Lines that load a scheme's every minion without saying why, as "line: text". */
export function unexplained(source: string): string[] {
  const lines = source.split('\n');
  return lines.flatMap((line, i) => {
    // The second argument, when there is one, asks for the open ones only (or is the caller's own choice of that).
    if (!/\.listTickets\((?:[^(),]|\([^()]*\))*\)/.test(line) || /^\s*(\/\/|\*)/.test(line)) return [];
    return lines.slice(Math.max(0, i - 2), i + 1).some((l) => l.includes('every minion')) ? [] : [`${i + 1}: ${line.trim()}`];
  });
}

test('a new load of every minion of a scheme needs an `every minion:` comment saying why', () => {
  const found = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => {
      const path = relative(root, join(root, 'src', f));
      return FROZEN.has(path) ? [] : unexplained(readFileSync(join(root, path), 'utf8')).map((hit) => `${path}:${hit}`);
    });
  assert.deepEqual(found, [], 'pass `true` for the open ones, use getTicketByNumber or a query in src/db/minions.ts, or say why in an `every minion:` comment');
});

test('the check sees an unexplained load, and passes an open-only or explained one', () => {
  assert.equal(unexplained('for (const t of store.listTickets(p.id)) sweep(t);').length, 1);
  assert.equal(unexplained('const ts = store\n  .listTickets(project.id)\n  .filter(open);').length, 1);
  assert.equal(unexplained('const t = store.listTickets(id(project)).find(named);').length, 1);
  assert.equal(unexplained('for (const t of store.listTickets(p.id, true)) sweep(t);').length, 0);
  assert.equal(unexplained('// every minion: once at boot.\nfor (const t of store.listTickets(p.id)) sweep(t);').length, 0);
  assert.equal(unexplained('// every minion: once.\nconst ts = store\n  .listTickets(p.id);').length, 0);
});
