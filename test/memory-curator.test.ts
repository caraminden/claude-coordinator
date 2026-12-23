import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readFolder } from '../src/memory-files.ts';
import { applyChanges, type Change, checkChanges, countLine, isBigCut, mergeBackup, saveFirst, KEEP_MS, MEMORY_PROPOSALS_SCHEMA, MemoryProposals, restoreSaved, splitTidy, withDrift, withLine } from '../src/memory-curator.ts';

const A = '---\nname: A\ndescription: first\n---\nalpha\n';
const B = '---\nname: B\ndescription: second\n---\nbeta\n';
const C = '---\nname: C\ndescription: unindexed\n---\ngamma\n';
const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'curator-'));
  roots.push(root);
  const dir = join(root, 'memory');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.md'), A);
  writeFileSync(join(dir, 'b.md'), B);
  writeFileSync(join(dir, 'c.md'), C);
  writeFileSync(join(dir, 'MEMORY.md'), '- [A](a.md) — first\n- [B](b.md) — second\n');
  return dir;
};
const view = (dir: string, kind: 'minions' | 'taskmaster' = 'minions') => readFolder({ label: 'x', kind, dir, id: 'x', rel: 'r' }, () => false);
/** The tidy's folder and the Taskmaster's in it (#2652), as the propose route reads them. */
const both = async (dir: string) => [await view(dir), await view(join(dir, 'taskmaster'), 'taskmaster')] as const;
const snapshot = (dir: string) => ['a.md', 'b.md', 'c.md', 'd.md', 'MEMORY.md'].map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null));

test('checkChanges refuses bad changes and keeps what each note was', async () => {
  const dir = setup();
  const v = await view(dir);
  const bad: [unknown, RegExp][] = [
    [[], /at least one/],
    [[{ action: 'zap', file: 'a.md', reason: 'r' }], /action/],
    [[{ action: 'flag', file: '../a.md', reason: 'r' }], /file name/],
    [[{ action: 'delete', file: 'MEMORY.md', reason: 'r' }], /MEMORY\.md only with flag/],
    [[{ action: 'flag', file: 'a.md', reason: '' }], /reason/],
    [
      [
        { action: 'flag', file: 'a.md', reason: 'r' },
        { action: 'delete', file: 'a.md', reason: 'r' },
      ],
      /two changes/,
    ],
    [[{ action: 'delete', file: 'zz.md', reason: 'r' }], /no note/],
    [[{ action: 'add', file: 'a.md', text: 'x', line: '- [A](a.md)', reason: 'r' }], /already exists/],
    [[{ action: 'edit', file: 'a.md', text: A, reason: 'r' }], /as it is now/],
    [[{ action: 'index', file: 'c.md', line: '- [C](a.md)', reason: 'r' }], /links the note/],
    [[{ action: 'index', file: 'c.md', line: '- [C](c.md)\n- [D](d.md)', reason: 'r' }], /one line/],
    [[{ action: 'index', file: 'a.md', line: '- [A](a.md) — first', reason: 'r' }], /as it is now/],
    [[{ action: 'add', file: 'd.md', text: 'x', reason: 'r' }], /needs line/],
  ];
  for (const [changes, msg] of bad) assert.throws(() => checkChanges(v, changes), msg, JSON.stringify(changes));
  const ok = checkChanges(v, [
    { action: 'edit', file: 'a.md', text: 'new a', line: '- [A](a.md) — first', reason: 'merged' },
    { action: 'index', file: 'c.md', line: '- [C](c.md) — unindexed', reason: 'unindexed' },
  ]);
  assert.equal(ok[0].text, 'new a\n');
  assert.equal(ok[0].line, null, 'an edit that keeps the line changes only the text');
  assert.equal(ok[0].was, A);
  assert.equal(ok[1].wasLine, null);
  const [flag] = checkChanges(v, [{ action: 'flag', file: 'MEMORY.md', reason: 'line 2 is prose over 150 characters' }]);
  assert.equal(flag.was, v.index, 'a flag on MEMORY.md itself keeps the index it judged, so the page sees it drift');
});

test('withLine replaces in place, drops duplicates, appends or removes', () => {
  const idx = '# Memory\n- [A](a.md) — old\n- [B](b.md)\n- [A again](a.md)\n';
  assert.equal(withLine(idx, 'a.md', '- [A](a.md) — new'), '# Memory\n- [A](a.md) — new\n- [B](b.md)\n');
  assert.equal(withLine(idx, 'c.md', '- [C](c.md)'), `${idx}- [C](c.md)\n`);
  assert.equal(withLine(idx, 'a.md', null), '# Memory\n- [B](b.md)\n');
  assert.equal(withLine('', 'a.md', '- [A](a.md)'), '- [A](a.md)\n');
});

test('nothing changes until approve, and only the ticked changes apply', async () => {
  const dir = setup();
  const before = snapshot(dir);
  const changes = checkChanges(await view(dir), [
    { action: 'edit', file: 'a.md', text: 'merged a+b', line: '- [A](a.md) — a and b', reason: 'merge' },
    { action: 'delete', file: 'b.md', reason: 'merged into a' },
    { action: 'index', file: 'c.md', line: '- [C](c.md) — unindexed', reason: 'unindexed' },
    { action: 'add', file: 'd.md', text: 'new', line: '- [D](d.md) — new', reason: 'split' },
  ]);
  assert.deepEqual(snapshot(dir), before, 'checking a proposal writes nothing');
  const gone: string[] = [];
  const { changes: out, backup } = applyChanges(dir, changes, new Set([1, 3, 4]), (f) => gone.push(f));
  assert.deepEqual(
    out.map((c) => c.outcome),
    ['applied', 'turned down', 'applied', 'applied'],
  );
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), 'merged a+b\n');
  assert.equal(readFileSync(join(dir, 'b.md'), 'utf8'), B, 'an unticked delete leaves the note');
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), '- [A](a.md) — a and b\n- [B](b.md) — second\n- [C](c.md) — unindexed\n- [D](d.md) — new\n');
  assert.deepEqual<string[]>(gone, []);
  assert.equal(backup.length, 3);
  // Put back restores every note and line, and removes the note the proposal added.
  assert.deepEqual(
    restoreSaved(dir, backup, (f) => gone.push(f)),
    { restored: 3, failed: [] },
  );
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(gone, ['d.md']);
});

test('a delete removes the note and its line, and put back brings both back', async () => {
  const dir = setup();
  const before = snapshot(dir);
  const changes = checkChanges(await view(dir), [{ action: 'delete', file: 'b.md', reason: 'stale' }]);
  const gone: string[] = [];
  const { backup } = applyChanges(dir, changes, new Set([1]), (f) => gone.push(f));
  assert.equal(existsSync(join(dir, 'b.md')), false);
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), '- [A](a.md) — first\n');
  assert.deepEqual(gone, ['b.md']);
  restoreSaved(dir, backup);
  assert.deepEqual(snapshot(dir), before);
});

test('put back into a full MEMORY.md leaves that note out and says so, and works once there is room', async () => {
  const dir = setup();
  const before = snapshot(dir);
  const { backup } = applyChanges(dir, checkChanges(await view(dir), [{ action: 'delete', file: 'b.md', reason: 'stale' }]), new Set([1]));
  const full = `- [A](a.md) — first\n${Array.from({ length: 199 }, (_, i) => `- line ${i}`).join('\n')}\n`;
  writeFileSync(join(dir, 'MEMORY.md'), full);
  const r = restoreSaved(dir, backup);
  assert.equal(r.restored, 0);
  assert.match(r.failed[0], /^b\.md \(MEMORY\.md would pass the 200 lines/);
  assert.equal(existsSync(join(dir, 'b.md')), false, 'the note waits for its line: no note nothing reaches');
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), full);
  writeFileSync(join(dir, 'MEMORY.md'), '- [A](a.md) — first\n');
  assert.deepEqual(restoreSaved(dir, backup), { restored: 1, failed: [] });
  assert.deepEqual(snapshot(dir), before);
});

test('an index already over the cap can be shortened, and Put back works while it stays over (2ME3)', async () => {
  const dir = setup();
  const filler = '- filler line that is long enough to count\n'.repeat(210);
  writeFileSync(join(dir, 'MEMORY.md'), `- [A](a.md) — first\n- [B](b.md) — second\n${filler}`);
  const before = snapshot(dir);
  const changes = checkChanges(await view(dir), [
    { action: 'index', file: 'a.md', line: '- [A](a.md) — 1st', reason: 'shorter' },
    { action: 'edit', file: 'b.md', text: 'tidier b', line: '- [B](b.md) — 2nd', reason: 'shorter' },
  ]);
  const { changes: out, backup } = applyChanges(dir, changes, new Set([1, 2]));
  assert.deepEqual(
    out.map((c) => c.outcome),
    ['applied', 'applied'],
  );
  assert.deepEqual(restoreSaved(dir, backup), { restored: 2, failed: [] });
  assert.deepEqual(snapshot(dir), before);
  // Growing it further still refuses.
  const grow = checkChanges(await view(dir), [{ action: 'add', file: 'd.md', text: 'new', line: '- [D](d.md)', reason: 'r' }]);
  assert.match(applyChanges(dir, grow, new Set([1])).changes[0].outcome!, /^failed: MEMORY.md would pass/);
});

test('a note changed since the proposal is skipped, and the page sees it first', async () => {
  const dir = setup();
  const changes = checkChanges(await view(dir), [
    { action: 'edit', file: 'a.md', text: 'curated', reason: 'r' },
    { action: 'index', file: 'c.md', line: '- [C](c.md) — x', reason: 'r' },
    { action: 'add', file: 'd.md', text: 'new', line: '- [D](d.md)', reason: 'r' },
    { action: 'flag', file: 'b.md', reason: 'live state: make it a pointer' },
  ]);
  writeFileSync(join(dir, 'a.md'), 'someone edited it\n');
  writeFileSync(join(dir, 'MEMORY.md'), '- [A](a.md) — first\n- [B](b.md) — second\n- [C](c.md) — by hand\n');
  writeFileSync(join(dir, 'd.md'), 'made by hand\n');
  assert.deepEqual(
    withDrift(dir, changes).map((c) => c.drifted),
    [true, true, true, false],
  );
  const { changes: out, backup } = applyChanges(dir, changes, new Set([1, 2, 3, 4]));
  assert.deepEqual(
    out.map((c) => c.outcome),
    ['changed since', 'changed since', 'changed since', 'noted'],
  );
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), 'someone edited it\n');
  assert.equal(readFileSync(join(dir, 'd.md'), 'utf8'), 'made by hand\n');
  assert.deepEqual(backup, []);
});

test('a full MEMORY.md fails that change before its note is touched, and the rest go on', async () => {
  const dir = setup();
  writeFileSync(join(dir, 'MEMORY.md'), `- [A](a.md) — first\n- [B](b.md) — second\n${'- filler\n'.repeat(198)}`);
  const changes = checkChanges(await view(dir), [
    { action: 'add', file: 'd.md', text: 'new', line: '- [D](d.md)', reason: 'r' },
    { action: 'edit', file: 'b.md', text: 'tidier b', reason: 'r' },
  ]);
  const { changes: out } = applyChanges(dir, changes, new Set([1, 2]));
  assert.match(out[0].outcome!, /^failed: MEMORY.md would pass/);
  assert.equal(existsSync(join(dir, 'd.md')), false);
  assert.equal(out[1].outcome, 'applied');
});

test('countLine names each kind once', () => {
  assert.equal(countLine([{ action: 'index' }, { action: 'index' }, { action: 'delete' }, { action: 'flag' }]), '1 delete, 2 index lines, 1 flag');
});

test('the store supersedes an open proposal, decides once, and drops old notes after 30 days', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE projects (id INTEGER PRIMARY KEY);INSERT INTO projects VALUES (1),(2);');
  db.exec(MEMORY_PROPOSALS_SCHEMA);
  const s = new MemoryProposals(db);
  const one = s.create({ project_id: 1, ticket_id: 10, folder: 'f', changes: [] }, 1000).proposal;
  s.create({ project_id: 2, ticket_id: 20, folder: 'f', changes: [] }, 1000);
  const { proposal: two, superseded } = s.create({ project_id: 1, ticket_id: 11, folder: 'f', changes: [] }, 2000);
  assert.deepEqual(
    superseded.map((p) => p.id),
    [one.id],
  );
  assert.equal(s.get(one.id)!.status, 'superseded');
  assert.equal(s.open(1)!.id, two.id);
  assert.equal(s.open(2)!.ticket_id, 20, 'another scheme keeps its own');
  const backup = [{ file: 'a.md', text: 'old', line: null }];
  assert.equal(s.decide(one.id, { status: 'applied', changes: [], backup, by: 'josh' }), false, 'a superseded one can no longer be decided');
  assert.equal(s.decide(two.id, { status: 'applied', changes: [], backup, by: 'josh' }, 3000), true);
  assert.equal(s.decide(two.id, { status: 'dismissed', changes: [], backup: [], by: 'cara' }), false, 'decided once');
  assert.deepEqual(
    s.kept(1).map((p) => p.backup),
    [backup],
  );
  assert.equal(s.prune(3000 + KEEP_MS - 1), 0);
  assert.equal(s.prune(3000 + KEEP_MS + 1), 1);
  assert.deepEqual(s.kept(1), []);
});

test('a change that fails after its first write still keeps its old copy for Put back (ME6)', async () => {
  const dir = setup();
  // A name so long that the temp file beside it can't be made: the line goes in, then the note's write fails.
  const long = `${'n'.repeat(240)}.md`;
  writeFileSync(join(dir, long), 'old long\n');
  writeFileSync(join(dir, 'MEMORY.md'), `- [A](a.md) — first\n- [L](${long}) — long\n`);
  const changes = checkChanges(await view(dir), [{ action: 'edit', file: long, text: 'new long', line: `- [L](${long}) — short`, reason: 'r' }]);
  const { changes: out, backup } = applyChanges(dir, changes, new Set([1]));
  assert.match(out[0].outcome!, /^failed/);
  assert.deepEqual(backup, [{ file: long, text: 'old long\n', line: `- [L](${long}) — long` }]);
  restoreSaved(dir, backup);
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), `- [A](a.md) — first\n- [L](${long}) — long\n`);
});

test('copies stored before the writes survive a kill, and the store keeps them off the kept list until the tidy is decided (2ME7)', async () => {
  const dir = setup();
  const changes = checkChanges(await view(dir), [
    { action: 'edit', file: 'a.md', text: 'tidied a', reason: 'r' },
    { action: 'edit', file: 'b.md', text: 'tidied b', reason: 'r' },
  ]);
  const first = saveFirst(dir, changes, new Set([1, 2]));
  assert.deepEqual(
    first.map((s) => s.text),
    [A, B],
  );
  writeFileSync(join(dir, 'a.md'), 'tidied a\n'); // the killed run wrote a.md, then died
  const { changes: out, backup } = applyChanges(dir, changes, new Set([1, 2]));
  assert.deepEqual(
    out.map((c) => c.outcome),
    ['changed since', 'applied'],
  );
  assert.deepEqual(
    backup.map((s) => s.file),
    ['b.md'],
  );
  const merged = mergeBackup(dir, out, backup, first);
  assert.deepEqual(merged.map((s) => [s.file, s.text]).sort(), [
    ['a.md', A],
    ['b.md', B],
  ]);
  // A note a person edited since is not put back over their edit.
  writeFileSync(join(dir, 'a.md'), 'a person edited it\n');
  assert.deepEqual(
    mergeBackup(dir, applyChanges(dir, changes, new Set([1])).changes, [], first).map((s) => s.file),
    ['b.md'],
  );

  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE projects (id INTEGER PRIMARY KEY);INSERT INTO projects VALUES (1);');
  db.exec(MEMORY_PROPOSALS_SCHEMA);
  const s = new MemoryProposals(db);
  const p = s.create({ project_id: 1, ticket_id: 1, folder: 'f', changes }).proposal;
  s.keepFirst(p.id, first);
  assert.deepEqual(s.kept(1), [], 'an open tidy is not on the Put back list');
  assert.deepEqual(s.get(p.id)!.backup, first);
  assert.equal(s.decide(p.id, { status: 'applied', changes: out, backup: merged, by: 'josh' }), true);
  assert.equal(s.kept(1).length, 1);
  const q = s.create({ project_id: 1, ticket_id: 1, folder: 'f', changes }).proposal;
  s.keepFirst(q.id, first);
  s.create({ project_id: 1, ticket_id: 1, folder: 'f', changes });
  assert.equal(s.kept(1).length, 1, 'a tidy a newer one superseded keeps its copy but offers no Put back');
});

test("a move takes a note and its index line to the Taskmaster's notes and back, and Put back undoes it (#2652)", async () => {
  const dir = setup();
  const tm = join(dir, 'taskmaster');
  mkdirSync(tm);
  const before = snapshot(dir);
  const [minions, own] = await both(dir);
  const changes = checkChanges(minions, [{ action: 'move', file: 'a.md', reason: 'only the Taskmaster uses it' }], own);
  assert.equal(changes[0].line, '- [A](a.md) — first', 'the line it had goes with it');
  assert.equal(countLine(changes), '1 move');
  const gone: string[] = [];
  const kept = saveFirst(dir, changes, new Set([1]));
  assert.deepEqual(
    kept.map((k) => [k.file, k.text === null]),
    [
      ['a.md', false],
      ['taskmaster/a.md', true],
    ],
  );
  const { changes: done, backup } = applyChanges(dir, changes, new Set([1]), (f) => gone.push(f));
  assert.equal(done[0].outcome, 'applied');
  assert.equal(existsSync(join(dir, 'a.md')), false);
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), '- [B](b.md) — second\n');
  assert.equal(readFileSync(join(tm, 'a.md'), 'utf8'), A);
  assert.equal(readFileSync(join(tm, 'MEMORY.md'), 'utf8'), '- [A](a.md) — first\n');
  assert.deepEqual(gone, ['a.md'], "the old place's saved copy goes, or a restore brings it back");
  assert.deepEqual(withDrift(dir, changes)[0].drifted, true, 'once applied, the page sees it moved on');

  // And back: a Taskmaster note named taskmaster/<file>, an edit of the other folder's note in the same tidy.
  const [m2, o2] = await both(dir);
  const back = checkChanges(
    m2,
    [
      { action: 'move', file: 'taskmaster/a.md', reason: 'minions need it after all', line: '- [A](a.md) — first, for minions' },
      { action: 'edit', file: 'b.md', text: 'beta 2', reason: 'newer' },
    ],
    o2,
  );
  const out = applyChanges(dir, back, new Set([1, 2]));
  assert.deepEqual(
    out.changes.map((c) => c.outcome),
    ['applied', 'applied'],
  );
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), A);
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), '- [B](b.md) — second\n- [A](a.md) — first, for minions\n');
  assert.equal(readFileSync(join(tm, 'MEMORY.md'), 'utf8'), '');
  assert.equal(existsSync(join(tm, 'a.md')), false);
  restoreSaved(dir, out.backup);
  restoreSaved(dir, backup);
  // Put back appends a line it brings back, as for a delete: the same lines, maybe in another order.
  const lines = (t: string | null) => (t ?? '').split('\n').filter(Boolean).sort();
  const after = snapshot(dir);
  assert.deepEqual(after.slice(0, 4), before.slice(0, 4), "both Put backs leave the minions' notes as they were");
  assert.deepEqual(lines(after[4]), lines(before[4]));
  assert.equal(existsSync(join(tm, 'a.md')), false);
  assert.equal(readFileSync(join(tm, 'MEMORY.md'), 'utf8'), '');
});

test("a move is refused when the note's name is taken in the other folder, and skipped when it got taken since (#2652)", async () => {
  const dir = setup();
  const tm = join(dir, 'taskmaster');
  mkdirSync(tm);
  writeFileSync(join(tm, 'b.md'), "the Taskmaster's own b");
  const [minions, own] = await both(dir);
  assert.throws(() => checkChanges(minions, [{ action: 'move', file: 'b.md', reason: 'x' }], own), /taskmaster\/b.md already exists/);
  assert.throws(() => checkChanges(minions, [{ action: 'move', file: 'a.md', reason: 'x' }]), /can't reach the Taskmaster's notes/);
  assert.throws(() => checkChanges(minions, [{ action: 'edit', file: 'taskmaster/b.md', text: 'x', reason: 'x' }]), /can't reach the Taskmaster's notes/);
  assert.throws(() => checkChanges(minions, [{ action: 'delete', file: 'taskmaster/../a.md', reason: 'x' }], own), /file must be/);
  assert.throws(
    () =>
      checkChanges(
        minions,
        [
          { action: 'move', file: 'a.md', reason: 'x' },
          { action: 'delete', file: 'taskmaster/a.md', reason: 'y' },
        ],
        own,
      ),
    /two changes|there is no note/,
  );
  const changes = checkChanges(minions, [{ action: 'move', file: 'a.md', reason: 'x' }], own);
  writeFileSync(join(tm, 'a.md'), 'written since');
  assert.equal(withDrift(dir, changes)[0].drifted, true);
  const out = applyChanges(dir, changes, new Set([1]));
  assert.equal(out.changes[0].outcome, 'changed since');
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), A, 'nothing moved');
  assert.equal(readFileSync(join(tm, 'a.md'), 'utf8'), 'written since');
});

test('a move a killed run left half done (the new copy in, the old one still there) finishes on the next apply, and Put back still undoes it (#2652)', async () => {
  const dir = setup();
  const tm = join(dir, 'taskmaster');
  mkdirSync(tm);
  const [minions, own] = await both(dir);
  const changes = checkChanges(minions, [{ action: 'move', file: 'a.md', reason: 'x' }], own);
  const saved = saveFirst(dir, changes, new Set([1]));
  // The killed run: its line and note went in, the old copy didn't go.
  writeFileSync(join(tm, 'MEMORY.md'), `${changes[0].line}\n`);
  writeFileSync(join(tm, 'a.md'), A);
  const out = applyChanges(dir, changes, new Set([1]));
  assert.equal(out.changes[0].outcome, 'applied');
  assert.ok(!existsSync(join(dir, 'a.md')), 'the old copy went');
  assert.equal(readFileSync(join(tm, 'a.md'), 'utf8'), A);
  assert.equal(readFileSync(join(tm, 'MEMORY.md'), 'utf8').split('\n').filter(Boolean).length, 1, 'its line is not written twice');
  restoreSaved(dir, saved);
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), A, 'Put back brings it home');
  assert.ok(!existsSync(join(tm, 'a.md')));
});

test('a note with no index line moves with one made from its frontmatter, so it lands reachable (#2652)', async () => {
  const dir = setup();
  mkdirSync(join(dir, 'taskmaster'));
  const [minions, own] = await both(dir);
  const changes = checkChanges(minions, [{ action: 'move', file: 'c.md', reason: 'x' }], own);
  assert.equal(changes[0].line, '- [C](c.md) — unindexed');
  applyChanges(dir, changes, new Set([1]));
  assert.equal(readFileSync(join(dir, 'taskmaster', 'MEMORY.md'), 'utf8'), '- [C](c.md) — unindexed\n');
});

// #2891 (Cara, 2026-12-22, picked "Only above 3").
const change = (id: number, action: Change['action'], over: Partial<Change> = {}): Change => ({ id, action, file: `n${id}.md`, text: null, line: null, reason: 'r', was: 'x'.repeat(100), wasLine: null, ...over });
const many = (n: number, from: number, action: Change['action'], over: Partial<Change> = {}) => Array.from({ length: n }, (_, i) => change(from + i, action, over));
const cut = { text: 'x'.repeat(49) };
const ids = (cs: Change[]) => cs.map((c) => c.id);

test('a big cut is an edit to under half the length: exactly half is not one', () => {
  assert.equal(isBigCut(change(1, 'edit', { text: 'x'.repeat(50) })), false);
  assert.equal(isBigCut(change(1, 'edit', cut)), true);
  assert.equal(isBigCut(change(1, 'add', { text: 'x', was: null })), false);
  assert.equal(isBigCut(change(1, 'delete')), false);
});

test('3 deletes and 3 big cuts apply whole; a 4th of either makes every delete and big cut wait, and nothing else', () => {
  const small = [change(20, 'index'), change(21, 'move'), change(22, 'add', { was: null, text: 'new' }), change(23, 'edit', { text: 'x'.repeat(50) }), change(24, 'flag')];
  const atLimit = [...many(3, 1, 'delete'), ...many(3, 11, 'edit', cut), ...small];
  assert.deepEqual(splitTidy(atLimit), { auto: atLimit, waiting: [] });
  for (const extra of [change(30, 'delete'), change(30, 'edit', cut)]) {
    const { auto, waiting } = splitTidy([...atLimit, extra]);
    assert.deepEqual(ids(auto), [20, 21, 22, 23, 24]);
    assert.deepEqual(ids(waiting), [1, 2, 3, 11, 12, 13, 30]);
  }
  assert.deepEqual(splitTidy([...many(9, 40, 'flag'), ...many(9, 60, 'index')]).waiting, [], 'flags and index lines never wait');
});

test("a run's earlier proposals count toward its limit, so a tidy sent in pieces has the same one", () => {
  const { auto, waiting } = splitTidy([change(4, 'delete'), change(5, 'index')], many(3, 1, 'delete'));
  assert.deepEqual([ids(auto), ids(waiting)], [[5], [4]]);
});

test('Put back in a full index: the line that leaves goes first, and an index change gives back only its line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-full-'));
  try {
    writeFileSync(join(dir, 'MEMORY.md'), `- [N](n.md) — n\n${'- x\n'.repeat(199)}`);
    writeFileSync(join(dir, 'n.md'), 'edited since');
    const saved = [
      { file: 'gone.md', text: 'old', line: '- [G](gone.md) — g' },
      { file: 'n.md', text: 'before', line: null },
    ];
    assert.deepEqual(restoreSaved(dir, saved, undefined, new Set(['n.md'])), { restored: 2, failed: [] });
    assert.equal(readFileSync(join(dir, 'n.md'), 'utf8'), 'edited since');
    assert.equal(readFileSync(join(dir, 'gone.md'), 'utf8'), 'old');
    assert.doesNotMatch(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), /n\.md\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
