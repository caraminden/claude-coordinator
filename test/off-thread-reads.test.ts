// A read run by readOff (src/off-thread-reads.ts) starts a worker that loads that file and everything it imports. With
// the server's big modules in reach a load takes five times the CPU (420 ms against 90 ms, #3075), on the box whose
// slowness the worker is there for. So its imports stay few.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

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
