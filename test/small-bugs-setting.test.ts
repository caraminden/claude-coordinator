// The Small bugs setting's starting values and saves (#2861): schemes already here start small bugs without a card, but
// Threadspace (4), FuckSpamTexts (8), Genesis Tree (9) and SpellAutoCombat (13), which Cara doesn't own; a new one asks first until its setup answers.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/db.ts';

test('schemes from before the setting get their starting values once; later picks and new schemes keep theirs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'small-bugs-'));
  try {
    const path = join(dir, 'c.db');
    let store = new Store(path);
    for (let i = 1; i <= 15; i++) store.createProject(`S${i}`, null);
    const of = (id: number) => store.getProject(id)!.small_bugs;
    assert.equal(of(1), 'ask', 'a new scheme asks first');
    // As a database from before the setting: no column.
    store.db.exec('ALTER TABLE projects DROP COLUMN small_bugs');
    store.db.close();
    store = new Store(path);
    for (let i = 1; i <= 15; i++) assert.equal(of(i), [4, 8, 9, 13].includes(i) ? 'ask' : 'start', `scheme ${i}`);
    store.setProjectSettings(4, { small_bugs: 'start' });
    store.setProjectSettings(2, { small_bugs: 'ask' });
    const later = store.createProject('Later', null).id;
    store.setSetting('schema_version', 100); // what a rollback to an older release leaves
    store.db.close();
    store = new Store(path);
    assert.deepEqual([of(4), of(2), of(later), of(1)], ['start', 'ask', 'ask', 'start']);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
