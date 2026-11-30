// #1722: the server's GitHub reads and posts are tallied by the shape of their path, a 304 apart (GitHub doesn't count
// it against the login's hour), so the next "API rate limit exceeded" says which poller spent the quota.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GhQuotaWatch, GhTally, ghGet, ghPost, ghShare, ghTally, pathShape, rateLimited, SHARE_MS } from '../src/gh-api.ts';

/** A folder holding a `gh` that runs `script`: this file's one fake. */
function fakeGh(prefix: string, script: string): string {
  const bin = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  return bin;
}

test('a 429, or a 403 naming the rate limit, is GitHub saying to slow down', () => {
  assert.equal(rateLimited({ status: 429, body: null }), true);
  assert.equal(rateLimited({ status: 403, body: { message: 'API rate limit exceeded for user ID 1.' } }), true);
  assert.equal(rateLimited({ status: 403, body: { message: 'Resource not accessible by integration' } }), false);
  assert.equal(rateLimited({ status: 200, body: { message: 'rate limit' } }), false);
});

test('a path keeps its repo and its query names, not run ids or values', () => {
  assert.equal(pathShape('repos/o/r/actions/runs?head_sha=abc123&per_page=20'), 'repos/o/r/actions/runs?head_sha&per_page');
  assert.equal(pathShape('repos/o/r/actions/runs/123456/jobs'), 'repos/o/r/actions/runs/N/jobs');
  assert.equal(pathShape('/repos/o/r/actions/workflows/tests.yml/runs?branch=main'), 'repos/o/r/actions/workflows/tests.yml/runs?branch');
  assert.equal(pathShape('repos/o/r/commits/0123456789abcdef0123456789abcdef01234567/pulls'), 'repos/o/r/commits/SHA/pulls');
});

test('the report counts what cost quota and what came back 304, busiest first, and starts afresh', () => {
  const t = new GhTally();
  assert.equal(t.report(), null, 'nothing asked: nothing to say');
  for (let i = 0; i < 3; i++) t.add('repos/o/r/actions/runs?status=in_progress', 200);
  t.add('repos/o/r/actions/runs?status=in_progress', 304);
  t.add('repos/o/r/actions/runs/5/jobs', 200);
  t.add('repos/o/r/actions/runs/6/jobs', 404);
  t.add('repos/o/r/actions/workflows', 304);
  t.add('repos/o/r/actions/workflows', 304);
  assert.equal(t.report(), '5 counted, 3 free (304): repos/o/r/actions/runs?status 3+1 free, repos/o/r/actions/runs/N/jobs 2, repos/o/r/actions/workflows 0+2 free');
  assert.equal(t.report(), null, 'a report starts the next one empty');
});

test('a report names at most its busiest few paths', () => {
  const t = new GhTally();
  for (let i = 0; i < 12; i++) for (let k = 0; k <= i; k++) t.add(`repos/o/r/p${i}`, 200);
  const r = t.report(3)!;
  assert.match(r, /^78 counted, 0 free \(304\): repos\/o\/r\/p11 12, repos\/o\/r\/p10 11, repos\/o\/r\/p9 10, and 9 more paths 45$/);
});

test("the server's reads and posts land in its tally: a 304 free, every other answer counted", async () => {
  const bin = fakeGh(
    'gh-tally-',
    `case "$*" in
  *If-None-Match*) printf 'HTTP/2.0 304 Not Modified\\r\\n\\r\\n'; exit 1 ;;
  *) printf 'HTTP/2.0 200 OK\\r\\n\\r\\n{}' ;;
esac`,
  );
  try {
    const as = { PATH: `${bin}:${process.env.PATH}` };
    ghTally.report();
    assert.equal((await ghGet('repos/o/r/actions/runs/7', null, as)).status, 200);
    assert.equal((await ghGet('repos/o/r/actions/runs/8', 'W/"e"', as)).status, 304);
    assert.equal((await ghPost('repos/o/r/actions/runs/7/rerun', as)).status, 200);
    assert.equal(ghTally.report(), '2 counted, 1 free (304): repos/o/r/actions/runs/N 1+1 free, repos/o/r/actions/runs/N/rerun 1');
  } finally {
    rmSync(bin, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

// #2511: on Nov 29 the server spent about 1,300 of the login's 2,250 calls in 54 min, most of them `actions/runs/N/jobs`
// read apart by CI wait, CI health, pre-ship and ship polls, each with its own etag cache. One answer serves them all.
test('readers of the same path share one answer for a few seconds, then its etag, so a second poller costs nothing', async () => {
  const bin = fakeGh(
    'gh-share-',
    `echo "$*" >> "$(dirname "$0")/calls"
case "$*" in
  *If-None-Match*) printf 'HTTP/2.0 304 Not Modified\\r\\nEtag: W/"j1"\\r\\n\\r\\n'; exit 1 ;;
  *) printf 'HTTP/2.0 200 OK\\r\\nEtag: W/"j1"\\r\\n\\r\\n{"jobs":[1]}' ;;
esac`,
  );
  const calls = join(bin, 'calls');
  try {
    const as = { PATH: `${bin}:${process.env.PATH}` };
    const path = 'repos/o/r/actions/runs/9/jobs?per_page=100';
    const said = () => readFileSync(calls, 'utf8').trim().split('\n');
    ghTally.report();
    // CI wait reads the run, then CI health and pre-ship read it within seconds, one with no etag and one with the shared one.
    assert.deepEqual(await ghGet(path, null, as), { status: 200, etag: 'W/"j1"', body: { jobs: [1] } });
    assert.deepEqual(await ghGet(path, null, as), { status: 200, etag: 'W/"j1"', body: { jobs: [1] } });
    assert.deepEqual(await ghGet(path, 'W/"j1"', as), { status: 304, etag: 'W/"j1"', body: null });
    assert.deepEqual(await ghGet('repos/o/r/actions/runs/9/jobs?filter=latest&per_page=100', null, as), { status: 200, etag: 'W/"j1"', body: { jobs: [1] } });
    assert.equal(said().length, 1);
    // A reader that acts on the run having just ended asks GitHub, with the shared etag.
    assert.deepEqual(await ghGet(path, null, as, true), { status: 200, etag: 'W/"j1"', body: { jobs: [1] } });
    assert.equal(said().length, 2);
    // Past the shared moment, a reader that never saw the answer asks with its etag: a free 304, and it gets the body.
    ghShare.ms = 0;
    assert.deepEqual(await ghGet(path, null, as), { status: 200, etag: 'W/"j1"', body: { jobs: [1] } });
    assert.equal(said().length, 3);
    assert.match(said()[1], /If-None-Match: W\/"j1"/);
    assert.match(said()[2], /If-None-Match: W\/"j1"/);
    assert.equal(ghTally.report(), '1 counted, 2 free (304), 3 shared: repos/o/r/actions/runs/N/jobs?per_page 1+2 free+2 shared, repos/o/r/actions/runs/N/jobs?filter&per_page 0+1 shared');
  } finally {
    ghShare.ms = SHARE_MS;
    rmSync(bin, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('under 1000 calls left, the Taskmaster hears once per GitHub hour', () => {
  const w = new GhQuotaWatch();
  const rate = (remaining: number, reset: number) => ({ resources: { core: { remaining, limit: 5000, reset } } });
  assert.equal(w.check(rate(1000, 3600), 0), null);
  assert.match(w.check(rate(999, 3600), 0)!, /999 of 5000 API calls left this hour, refilling in 60 min/);
  assert.equal(w.check(rate(400, 3600), 60_000), null);
  assert.match(w.check(rate(800, 7200), 3_600_000)!, /800 of 5000/);
  assert.equal(w.check(null), null);
});

test('a slow read never replaces an answer asked for after it, and answers no one asks about go', () => {
  const t0 = Date.now();
  try {
    ghShare.keep('k', t0, 'W/"new"', 'new');
    ghShare.keep('k', t0 - 1_000, 'W/"old"', 'old');
    assert.equal(ghShare.got.get('k')?.body, 'new');
    ghShare.keep('stale', t0 - 6 * 60_000, 'W/"s"', 's');
    ghShare.keep('k2', t0, 'W/"x"', 'x');
    assert.equal(ghShare.got.has('stale'), false);
    for (let i = 0; i < 450; i++) ghShare.keep(`n${i}`, t0, 'W/"n"', i);
    assert.equal(ghShare.got.size, 400);
    assert.equal(ghShare.got.has('n449'), true);
  } finally {
    ghShare.got.clear();
  }
});
