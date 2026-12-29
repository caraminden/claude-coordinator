// FuckSpamTexts goes from Josh to Cara once, at the boot that brings it (#3078): fuckSpamTextsToCara, src/db/people.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { SCHEMA_HISTORY, SCHEMA_VERSION, Store } from '../src/db.ts';

const root = mkdtempSync(join(tmpdir(), 'scheme-owner-once-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const at = SCHEMA_HISTORY.find(([, what]) => what.includes('#3078'))![0];

let n = 0;
/** A database as the release before left it: `schemes` schemes, the 4th and 8th Josh's, the 8th split with Cara a member. */
function before(schemes = 8) {
  const file = join(root, `${n++}.db`);
  const s = new Store(file);
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = s.createUser({ name: 'Josh', login: 'josh' });
  for (let i = 1; i <= schemes; i++) s.createProject(i === 8 ? 'FuckSpamTexts' : `Scheme ${i}`, null, i === 4 || i === 8 ? josh.id : cara.id);
  if (schemes >= 8) {
    s.addMember(8, cara.id);
    s.createTicket({ project_id: 8, kind: 'coordinator', title: 'Coordinator', permission_mode: 'default', created_by: 'Taskmaster' });
    s.splitScheme(8, cara.id);
  }
  s.setSetting('schema_version', at - 1);
  s.db.close();
  return { file, cara, josh };
}
const open = <T>(file: string, read: (s: Store) => T): T => {
  const s = new Store(file);
  try {
    return read(s);
  } finally {
    s.db.close();
  }
};
const people = (s: Store, id: number) => s.listMembers(id).map((m) => `${m.login}${m.owner ? ' owner' : ''}`);

test('the swap: Cara owns FuckSpamTexts, Josh stays in it as a member with their own Taskmaster, and no other scheme changes', () => {
  const { file, cara, josh } = before();
  open(file, (s) => {
    assert.deepEqual(people(s, 8), ['cara owner', 'josh']);
    assert.ok(s.inScheme(josh.id, 8) && s.hearsScheme(josh.id, 8) && s.canSee({ uid: josh.id }, 8));
    assert.equal(s.coordinatorFor(8, josh.id)?.coordinator_of, josh.id);
    assert.equal(s.coordinatorFor(8, cara.id)?.coordinator_of, cara.id);
    assert.equal(s.getOverlord(8)?.coordinator_of, null);
    assert.deepEqual(people(s, 4), ['josh owner']);
    for (const id of [1, 2, 3, 5, 6, 7]) assert.deepEqual(people(s, id), ['cara owner']);
    assert.equal(s.getSetting('schema_version'), SCHEMA_VERSION);
  });
});

test('a later boot changes nothing: an owner picked since stays, Josh again included', () => {
  const { file, josh } = before();
  const first = open(file, (s) => s.db.prepare('SELECT * FROM project_members').all());
  assert.deepEqual(
    open(file, (s) => s.db.prepare('SELECT * FROM project_members').all()),
    first,
  );
  open(file, (s) => s.db.prepare('UPDATE projects SET owner_id = ? WHERE id = 8').run(josh.id));
  assert.equal(
    open(file, (s) => s.getProject(8)?.owner_id),
    josh.id,
  );
});

test("it does nothing when Josh doesn't own the scheme any more, or scheme 8 is another one, even with FuckSpamTexts at a different number", () => {
  const moved = before();
  const third = open(moved.file, (s) => {
    const rachel = s.createUser({ name: 'Rachel', login: 'rachel' });
    s.db.prepare('UPDATE projects SET owner_id = ? WHERE id = 8').run(rachel.id);
    s.db.prepare('DELETE FROM project_members WHERE user_id = ?').run(moved.josh.id);
    s.setSetting('schema_version', at - 1);
    return rachel;
  });
  open(moved.file, (s) => {
    assert.equal(s.getProject(8)?.owner_id, third.id);
    assert.ok(!s.inScheme(moved.josh.id, 8));
  });

  const other = before();
  open(other.file, (s) => {
    s.db.prepare("UPDATE projects SET owner_id = ?, name = 'Something else' WHERE id = 8").run(other.josh.id);
    s.db.prepare("UPDATE projects SET name = 'FuckSpamTexts' WHERE id = 4").run();
    s.setSetting('schema_version', at - 1);
  });
  open(other.file, (s) => {
    assert.deepEqual(people(s, 8), ['josh owner', 'cara']);
    assert.deepEqual(people(s, 4), ['josh owner']);
  });
});

test('a database without scheme 8, or with no Cara in it, opens unchanged', () => {
  const few = before(4);
  open(few.file, (s) => {
    assert.deepEqual(people(s, 4), ['josh owner']);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM project_members').get()!.n, 0);
  });
  const alone = before();
  open(alone.file, (s) => {
    s.db.prepare('UPDATE projects SET owner_id = ? WHERE id = 8').run(alone.josh.id);
    s.db.prepare("UPDATE users SET login = 'someone' WHERE login = 'cara'").run();
    s.setSetting('schema_version', at - 1);
  });
  assert.equal(
    open(alone.file, (s) => s.getProject(8)?.owner_id),
    alone.josh.id,
  );
});
