import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { stubScript } from '../tools/ui-shot.ts';

/** Run the stub script against a fake page at `pageUrl`; returns its fetch and the hit list. */
function fakePage(pageUrl: string, stubs: { path: string; json: string }[]) {
  const real = async () => ({ real: true });
  class Response {
    body: string;
    constructor(body: string) {
      this.body = body;
    }
  }
  const window: Record<string, unknown> = { fetch: real };
  runInNewContext(stubScript(stubs), { window, location: new URL(pageUrl), URL, Response });
  const fetch = window.fetch as (u: string) => Promise<{ real?: boolean; body?: string }>;
  return { fetch, hits: () => Array.from(window.__uiShotStubHits as number[]) };
}

test('an /api/x stub answers a fetch to /c/api/x, the base the page is served under', async () => {
  const p = fakePage('http://127.0.0.1:1/c/', [{ path: '/api/x', json: '{"n":1}' }]);
  assert.equal((await p.fetch('/c/api/x')).body, '{"n":1}');
  assert.equal((await p.fetch('/api/x')).body, '{"n":1}');
  assert.deepEqual(p.hits(), [0]);
});

test('a query stub still needs its query, with or without the base', async () => {
  const p = fakePage('http://127.0.0.1:1/c/', [{ path: '/api/x?a=1', json: '1' }]);
  assert.equal((await p.fetch('/c/api/x?a=1')).body, '1');
  assert.equal((await p.fetch('/c/api/x?a=2')).real, true);
});

test('a page at the root has no prefix, and other paths fall through', async () => {
  const p = fakePage('http://127.0.0.1:1/', [{ path: '/api/x', json: '1' }]);
  assert.equal((await p.fetch('/api/y')).real, true);
  assert.deepEqual(p.hits(), []);
});

test('a stub no fetch matched is not in the hit list, so the run can warn', async () => {
  const p = fakePage('http://127.0.0.1:1/c/', [
    { path: '/api/x', json: '1' },
    { path: '/api/never', json: '1' },
  ]);
  await p.fetch('/c/api/x');
  assert.deepEqual(p.hits(), [0]);
});
