// A read run by readOff (src/off-thread-reads.ts) starts a worker that loads that file and everything it imports. With
// the server's big modules in reach a load takes five times the CPU (420 ms against 90 ms, #3075), on the box whose
// slowness the worker is there for. So its imports stay few.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Store } from '../src/db.ts';
import { readOff } from '../src/off-thread-reads.ts';

test('the read worker loads only small modules', async () => {
  const entry = join(import.meta.dirname, '..', 'src', 'off-thread-reads.ts');
  const script = `import { registerHooks } from 'node:module';
    const seen = new Set();
    registerHooks({ load(url, ctx, next) { if (url.startsWith('file:')) seen.add(url); return next(url, ctx); } });
    await import(${JSON.stringify(entry)});
    console.log(JSON.stringify([...seen].map((u) => u.replace(/.*\\/src\\//, ''))));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);
  const loaded = JSON.parse(stdout) as string[];
  assert.ok(loaded.includes('chat-reads.ts'), 'the hook saw the loads');
  assert.ok(loaded.length <= 20, `${loaded.length} modules: a read's code belongs in a module with few imports (src/chat-reads.ts). Loaded: ${loaded.join(', ')}`);
});

test("read_minion's page is read on a worker: the newest words, with cards, tool calls and replaced replies left out", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'off-thread-reads-'));
  const store = new Store(join(dir, 'test.db'));
  try {
    const p = store.createProject('Elsewhere', null);
    const { id } = store.createTicket({ project_id: p.id, title: 'M', permission_mode: 'default', created_by: 'Josh' });
    const says = (text: string, more = {}) => store.addEvent(id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text }] }, ...more });
    store.addEvent(id, 'user_message', { author: 'Josh', text: 'go', uploads: ['secret.png'] });
    says('first');
    says('sent back', { replaced: true });
    store.addEvent(id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });
    store.addEvent(id, 'question', { id: 'q' });
    says('last');
    // The server's own connection never runs it: it is refused any read here.
    const prepare = store.db.prepare;
    store.db.prepare = () => {
      throw new Error("read on the server's thread");
    };
    const { events, skipped } = await readOff(store.db, 'readableEvents', { id, last: 2 }).finally(() => {
      store.db.prepare = prepare;
    });
    assert.equal(skipped, 1);
    assert.deepEqual(
      JSON.parse(await readOff(store.db, 'allEvents', { id })),
      store.listEvents(id).map((e) => ({ ...e })),
    );
    assert.deepEqual(
      events.map((e) => JSON.parse(e.data).message.content[0].text),
      ['first', 'last'],
    );
    const all = await readOff(store.db, 'readableEvents', { id, last: 50 });
    assert.deepEqual(JSON.parse(all.events[0].data), { author: 'Josh', text: 'go' });
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
