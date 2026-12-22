// The kit check (#2830): a deploy that changes public/ui/ runs the CI of each scheme whose tests load the live kit, once, on
// its main, and only a main that went from passing to failing is news. Real git repos and outbox; GitHub is a stand-in.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { type Project, Store } from '../src/db.ts';
import type { Suspect } from '../src/deploy-watch.ts';
import type { ListedRun } from '../src/kit-sync-ci.ts';
import { KitUiCheck, type KitUiDeps, loadsKit, DISPATCH_MS, MAX_TRIES, registerKitUi, RETRY_MS } from '../src/kit-ui-check.ts';
import { Outbox, type OutboxRunner } from '../src/outbox.ts';
import { testPins } from './helpers.ts';
import { fake } from './typed.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'kit-ui-check-'));
after(() => rmSync(root, { recursive: true, force: true }));
const MIN = 60_000;
const CI = '.github/workflows/ci.yml';
/** Theory of Crafting's: its tests' config fetches the live kit, and its CI runs on land/** only. */
const TOC = {
  'vitest.config.ts': "const KIT = '/apps/_citadel/ui/';\nconst CITADEL = process.env.CITADEL_URL ?? 'http://127.0.0.1:8573';\n",
  [CI]: "on:\n  push:\n    branches: ['land/**']\n  workflow_dispatch:\nenv:\n  CITADEL_URL: ${{ vars.CITADEL_URL }}\n",
};
/** The log of #2811's break, as GitHub gave it. */
const BREAK = ["TypeError: Cannot read properties of undefined (reading 'hide')", ' ❯ showFailed .cache/citadel-ui/optimistic.js:101:5', '', 'This error originated in "app/web/support-values.test.ts" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.'].join('\n');

let k = 0;
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
function repo(files: Record<string, string>) {
  const dir = join(root, `repo${++k}`);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  commit(dir, 'start', files);
  return dir;
}
function commit(dir: string, subject: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', subject);
  return git(dir, 'rev-parse', 'HEAD');
}

let boxes: Outbox[] = [];
beforeEach(() => void (boxes = []));
afterEach(() => boxes.forEach((b) => b.stop()));

type World = Awaited<ReturnType<typeof world>>;
async function world(opts: { files?: Record<string, string>; gh?: Project['gh_runners']; billed?: boolean } = {}) {
  const store = new Store(join(root, `t${++k}.db`));
  const home = store.createProject('Citadel', null);
  const dir = repo(opts.files ?? TOC);
  const p = store.createProject('Theory of Crafting', 'https://github.com/cara/toc');
  store.db.prepare('UPDATE projects SET repo_dir = ?, gh_runners = ? WHERE id = ?').run(dir, opts.gh ?? 'ask', p.id);
  const citadel = repo({ 'public/ui/optimistic.js': '1', 'src/a.ts': '1' });
  const minion = (title: string) => {
    const t = store.createTicket({ project_id: home.id, title, permission_mode: 'default', created_by: 'Cara' });
    store.updateTicket(t.id, { status: 'closed' }); // shipped, so dismissed
    return store.getTicket(t.id)!;
  };
  const w = {
    store,
    dir,
    citadel,
    project: p.id,
    minion,
    now: Date.UTC(2026, 11, 22, 8, 0),
    runs: [] as ListedRun[],
    logs: new Map<string, string>(),
    calls: [] as string[],
    owners: new Map<string, number>(),
    alerted: null as number | null,
    paused: false,
    sent: [] as { to: string; text: string }[],
    check: fake<KitUiCheck>({}),
    outbox: fake<Outbox>({ stop: () => {} }),
    /** A run of the scheme's CI on `sha`. */
    ci(over: Partial<ListedRun>, log?: string) {
      const id = 100 + w.runs.length;
      const r: ListedRun = { id, status: 'completed', conclusion: 'success', attempt: 1, path: CI, branch: 'land/full/ticket/1-x', at: w.now, updated: w.now, url: `https://github.com/cara/toc/actions/runs/${id}`, event: 'push', sha: git(dir, 'rev-parse', 'HEAD'), ...over };
      w.runs.unshift(r);
      if (log) w.logs.set(`${id}:${r.attempt}`, log);
      return r;
    },
    /** End the check's run, or its re-run. */
    end(conclusion: string, log?: string) {
      const r = w.runs[0];
      Object.assign(r, { status: 'completed', conclusion, updated: w.now });
      if (log) w.logs.set(`${r.id}:${r.attempt}`, log);
    },
    pushes: () => w.calls.filter((c) => c.startsWith('push')).length,
    /** A deploy goes live with these commits; each is `[minion, file]`. */
    async deploy(...by: [number, string][]) {
      let head = git(citadel, 'rev-parse', 'HEAD');
      for (const [id, file] of by) {
        head = commit(citadel, `#${store.getTicket(id)?.number}: change ${file}`, { [file]: `${++k}` });
        w.owners.set(head, id);
      }
      w.now += MIN;
      await w.check.live(head);
      return head;
    },
    async tick(minutes = 1) {
      w.now += minutes * MIN;
      await w.check.tick();
      await w.outbox.poke({ type: 'tick' });
    },
    /** The server, started afresh on the same database. */
    async boot() {
      w.outbox.stop();
      let events = 0;
      const runner = fake<OutboxRunner>({
        send: (id: number, _a: string, text: string) => (w.sent.push({ to: `#${id}`, text }), { event: { id: ++events } }),
        holds: () => true,
        onLane: (_id: number, _w: string, step: () => unknown) => Promise.resolve().then(step),
        leaveMail: () => {},
      });
      w.outbox = new Outbox(store, runner, { author: 'Citadel', now: () => w.now });
      boxes.push(w.outbox);
      registerKitUi(w.outbox, (project, text) => !!w.sent.push({ to: `tm${project}`, text }));
      w.check = new KitUiCheck(deps);
      await w.outbox.boot();
    },
  };
  const deps: KitUiDeps = {
    store,
    outbox: new Proxy(fake<Outbox>({}), { get: (_t, key) => Reflect.get(w.outbox, key).bind(w.outbox) }),
    dir: citadel,
    schemes: () => store.listProjects().filter((x) => x.id !== home.id),
    paused: () => w.paused,
    env: () => ({}),
    now: () => w.now,
    ci: {
      recent: async () => w.runs.map((r) => ({ ...r })),
      run: async (_r, id) => ({ ...w.runs.find((r) => r.id === id)! }),
      on: async (_r, sha, path, since, _e, branch) => {
        const r = w.runs.find((x) => x.sha === sha && x.path === path && x.at >= since && (!branch || x.branch === branch));
        return r ? { ...r } : null;
      },
      rerun: async (_r, id) => {
        w.calls.push('rerun');
        const r = w.runs.find((x) => x.id === id)!;
        Object.assign(r, { attempt: r.attempt + 1, status: 'queued', conclusion: null });
        return true;
      },
      push: async (_d, sha, branch) => {
        w.calls.push(sha ? `push ${branch}` : `delete ${branch}`);
        if (sha && (branch.startsWith('land/') || !(opts.files ?? TOC)[CI].includes('branches:'))) w.ci({ sha, branch, status: 'queued', conclusion: null });
        return true;
      },
      dispatch: async (_r, _p, ref) => {
        w.calls.push(`dispatch ${ref}`);
        w.ci({ branch: ref, event: 'workflow_dispatch', status: 'queued', conclusion: null });
        return true;
      },
      billed: async () => !!opts.billed,
    },
    log: async (_r, id) => {
      const text = w.logs.get(`${id}:${w.runs.find((r) => r.id === id)!.attempt}`);
      return text ? { job: 'check', text } : null;
    },
    who: async (d) => {
      const by = new Map<number, Suspect>();
      for (const sha of git(citadel, 'rev-list', '--reverse', `${d.prev}..${d.commit}`).split('\n').filter(Boolean)) {
        const id = w.owners.get(sha)!;
        const s = by.get(id) ?? { ticketId: id, number: store.getTicket(id)!.number, commits: [] };
        s.commits.push({ sha, subject: git(citadel, 'log', '-1', '--format=%s', sha) });
        by.set(id, s);
      }
      return { suspects: [...by.values()], unowned: [] };
    },
    alerted: () => w.alerted,
  };
  await w.boot();
  await w.check.live(git(citadel, 'rev-parse', 'HEAD'));
  return w;
}
const UI = 'public/ui/optimistic.js';
/** Main passed on a ship's run before; the kit change went live and its run is going. */
async function going(w: World, ...by: [number, string][]) {
  w.ci({});
  await w.deploy(...by);
  await w.tick();
  assert.equal(w.pushes(), 1);
}
const tos = (w: World) => w.sent.map((s) => s.to).sort();

test('which schemes: a test config that fetches the live kit counts; a stub, a dev proxy and an app page do not; a later one is picked up', async () => {
  assert.equal(await loadsKit(repo(TOC)), true);
  const stub = repo({
    'test/dom.ts': 'onResolve({ filter: /_citadel/ui/status.js/ }, stub)',
    'test/http.test.ts': "expect(citadelUrl()).toBe('http://127.0.0.1:8573')",
    'tools/dev.ts': "if (url.startsWith('/apps/_citadel/ui/')) proxy(process.env.CITADEL_URL)",
    'web/main.ts': "import { toast } from '/apps/_citadel/ui/status.js'; // https://citadel.zip",
  });
  assert.equal(await loadsKit(stub), false);
  commit(stub, 'load the real kit', { 'test/kit.test.ts': 'await fetch(`${process.env.CITADEL_URL}/apps/_citadel/ui/status.js`)' });
  assert.equal(await loadsKit(stub), true);
});

test("#2811's break: green before, red twice after: the Taskmaster and the dismissed minion each hear once, with the test, the log and the run", async () => {
  const w = await world();
  const m = w.minion('toast handles');
  await going(w, [m.id, UI]);
  assert.match(w.calls[0], /^push land\/full\/kit-ui\/[0-9a-f]{8}$/, "the scheme's own CI lane");
  w.end('failure', BREAK);
  await w.tick();
  assert.deepEqual(w.sent, [], 'one re-run first');
  w.end('failure', BREAK);
  await w.tick();
  await w.tick();
  assert.deepEqual(tos(w), [`#${m.id}`, `tm${w.project}`]);
  for (const { text } of w.sent) {
    assert.match(text, /reading 'hide'/);
    assert.match(text, /app\/web\/support-values\.test\.ts/);
    assert.match(text, /actions\/runs\/101/);
    assert.match(text, new RegExp(`The kit change: Citadel #${m.number} `));
  }
  assert.match(w.calls.at(-1)!, /^delete /, 'no scratch branch left');
  assert.equal(w.calls.filter((c) => c === 'rerun').length, 1);
  // The next kit change finds main red the same way: known, so nobody hears again.
  await w.deploy([m.id, UI]);
  await w.tick();
  w.end('failure', BREAK);
  await w.tick();
  assert.equal(w.sent.length, 2);
});

test('several minions in one deploy: one run, each told, none blamed; one that left the kit alone hears nothing', async () => {
  const w = await world();
  const [a, b, c] = ['a', 'b', 'c'].map(w.minion);
  await going(w, [a.id, UI], [b.id, 'public/ui/status.js'], [c.id, 'src/a.ts']);
  w.end('failure', BREAK);
  await w.tick();
  w.end('failure', BREAK);
  await w.tick();
  assert.deepEqual(tos(w), [`#${a.id}`, `#${b.id}`, `tm${w.project}`]);
  assert.match(w.sent[0].text, /which one did it isn't known: Citadel #1 .*Citadel #2 /);
});

test('red before with the same failure: nobody hears, and nothing is re-run; a failure it did not have then is news', async () => {
  for (const [log, heard] of [
    [BREAK, 0],
    [`${BREAK}\nFAIL app/other.test.ts > new`, 2],
  ] as const) {
    const w = await world();
    w.ci({ conclusion: 'failure' }, heard ? 'FAIL app/old.test.ts > old' : BREAK);
    await w.deploy([w.minion('a').id, UI]);
    await w.tick();
    w.end('failure', log);
    await w.tick();
    if (heard) w.end('failure', log);
    await w.tick();
    assert.equal(w.sent.length, heard);
    assert.equal(w.calls.includes('rerun'), !!heard);
  }
});

test('a flake that passes on its re-run, and a green run: nobody hears', async () => {
  const w = await world();
  await going(w, [w.minion('a').id, UI]);
  w.end('failure', BREAK);
  await w.tick();
  w.end('success');
  await w.tick();
  assert.deepEqual(w.sent, []);
  await w.deploy([w.minion('b').id, UI]);
  await w.tick();
  w.end('success');
  await w.tick();
  assert.deepEqual(w.sent, []);
  assert.equal(w.pushes(), 2);
});

test('cancelled, a start that failed, or no run at all is no break: tried again a few times, then left for the next kit change', async () => {
  for (const how of ['cancelled', 'startup_failure', 'never']) {
    const w = await world();
    await going(w, [w.minion('a').id, UI]);
    for (let i = 0; i < 12; i++) {
      if (how === 'never') w.runs = w.runs.filter((r) => r.status === 'completed');
      else if (w.runs[0].status !== 'completed') w.end(how);
      await w.tick(RETRY_MS / MIN + 6);
    }
    assert.deepEqual(w.sent, [], how);
    assert.equal(w.pushes(), MAX_TRIES, how);
    assert.match(w.calls.at(-1)!, /^delete /);
  }
});

test('a restart during the run, and one between the message and the saved state: the check goes on and each hears once', async () => {
  const w = await world();
  await going(w, [w.minion('a').id, UI]);
  await w.boot();
  await w.check.live(git(w.citadel, 'rev-parse', 'HEAD')); // each boot says what is live
  w.end('failure', BREAK);
  await w.tick();
  await w.boot();
  w.end('failure', BREAK);
  const before = w.check.state();
  await w.tick();
  assert.equal(w.sent.length, 2);
  w.store.setSetting('kit-ui-check', before); // killed before its end was saved
  await w.boot();
  await w.tick();
  await w.tick();
  assert.equal(w.sent.length, 2);
  assert.equal(w.pushes(), 1);
});

test('kit deploys during a run share the one after it, and its message names them all', async () => {
  const w = await world();
  const [a, b, c] = ['a', 'b', 'c'].map(w.minion);
  await going(w, [a.id, UI]);
  await w.deploy([b.id, UI]);
  await w.deploy([c.id, UI]);
  await w.tick();
  assert.equal(w.pushes(), 1);
  w.end('failure', BREAK); // of a kit no longer live
  await w.tick();
  await w.tick();
  assert.equal(w.pushes(), 2);
  assert.deepEqual(w.sent, []);
  w.end('failure', BREAK);
  await w.tick();
  w.end('failure', BREAK);
  await w.tick();
  await w.tick();
  assert.equal(w.pushes(), 2);
  assert.deepEqual(tos(w), [`#${a.id}`, `#${b.id}`, `#${c.id}`, `tm${w.project}`]);
});

test('no run for a deploy that left the kit alone, a scheme that does not load it, or the first deploy with nothing saved', async () => {
  const w = await world();
  w.ci({});
  await w.deploy([w.minion('a').id, 'src/a.ts']);
  await w.tick();
  const other = await world({ files: { [CI]: TOC[CI] } });
  other.ci({});
  await other.deploy([other.minion('a').id, UI]);
  await other.tick();
  assert.deepEqual([...w.calls, ...other.calls], []);
  assert.equal(w.check.state().live, git(w.citadel, 'rev-parse', 'HEAD'));
});

test('a scheme whose CI runs on main only is dispatched on a scratch branch, never on main', async () => {
  const w = await world({ files: { ...TOC, [CI]: 'on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n' } });
  w.ci({ branch: 'main' });
  await w.deploy([w.minion('a').id, UI]);
  await w.tick();
  assert.equal(w.calls.length, 1, 'the push may start one by itself');
  await w.tick(DISPATCH_MS / MIN);
  assert.match(w.calls[1], /^dispatch citadel-kit-ui\//);
});

test('a scheme whose CI runs on any push and can be dispatched gets one run, not two', async () => {
  const w = await world({ files: { ...TOC, [CI]: 'on:\n  push:\n  workflow_dispatch:\n' } });
  w.ci({ branch: 'main' });
  await w.deploy([w.minion('a').id, UI]);
  await w.tick();
  await w.tick(DISPATCH_MS / MIN);
  w.end('success');
  await w.tick();
  assert.deepEqual(
    w.calls.map((c) => c.split(' ')[0]),
    ['push', 'delete'],
  );
});

test('beside a lint workflow with a newer green, the one that runs the tests is checked', async () => {
  const yml = "on:\n  push:\n    branches: ['land/**']\njobs:\n";
  const LINT = '.github/workflows/lint.yml';
  const w = await world({ files: { ...TOC, [CI]: `${yml}  t: { steps: [{ run: npm test }] }\n`, [LINT]: `${yml}  l: { steps: [{ run: npm run lint }] }\n` } });
  w.ci({});
  w.now += MIN;
  w.ci({ path: LINT });
  await w.deploy([w.minion('a').id, UI]);
  await w.tick();
  assert.equal(w.check.state().schemes[w.project].run?.path, CI);
});

test("a paused scheme's check waits for its resume, and a repo that can't be read is tried again", async () => {
  const w = await world();
  w.ci({});
  w.paused = true;
  await w.deploy([w.minion('a').id, UI]);
  await w.tick();
  assert.equal(w.pushes(), 0);
  w.paused = false;
  const at = (dir: string) => w.store.db.prepare('UPDATE projects SET repo_dir = ? WHERE id = ?').run(dir, w.project);
  at(join(root, 'gone'));
  await w.tick();
  assert.equal(w.pushes(), 0);
  at(w.dir);
  await w.tick(RETRY_MS / MIN);
  assert.equal(w.pushes(), 1);
});

test('killed right after GitHub took the re-run: its red is the second one, not a reason for a third', async () => {
  const w = await world();
  await going(w, [w.minion('a').id, UI]);
  w.end('failure', BREAK);
  const before = w.check.state();
  await w.tick();
  w.store.setSetting('kit-ui-check', before);
  await w.boot();
  w.end('failure', BREAK);
  await w.tick();
  assert.equal(w.calls.filter((c) => c === 'rerun').length, 1);
  assert.equal(w.sent.length, 2);
});

test('a nightly run since the kit went live is not read as the check, and a baseline on an older commit says so', async () => {
  const w = await world();
  w.ci({});
  commit(w.dir, 'untested', { 'a.txt': '1' });
  await w.deploy([w.minion('a').id, UI]);
  w.now += MIN;
  w.ci({ event: 'schedule', conclusion: 'failure' }, BREAK);
  await w.tick();
  assert.equal(w.pushes(), 1);
  w.end('failure', BREAK);
  await w.tick();
  w.end('failure', BREAK);
  await w.tick();
  assert.match(w.sent[0].text, /main has 1 newer commit since, which could be the cause/);
});

test("a run its ship made on main's commit since the kit went live is read, not repeated", async () => {
  const w = await world();
  w.ci({});
  await w.deploy([w.minion('a').id, UI]);
  w.now += MIN;
  w.ci({});
  await w.tick();
  await w.tick();
  assert.deepEqual(w.calls, []);
  assert.equal(w.check.state().schemes[w.project].last?.red, false);
});

test("CI on GitHub's paid runners is asked about once, not started, unless the scheme allows it", async () => {
  const w = await world({ billed: true });
  w.ci({});
  for (let i = 0; i < 2; i++) {
    await w.deploy([w.minion('a').id, UI]);
    await w.tick();
    w.store.db.prepare("DELETE FROM deliveries WHERE state = 'sent'").run(); // pruned after a day
  }
  assert.deepEqual([w.pushes(), tos(w)], [0, [`tm${w.project}`]]);
  const ok = await world({ billed: true, gh: 'ok' });
  await going(ok, [ok.minion('a').id, UI]);
});

test("one red, one wake: CI health's own alert leaves only the minion to tell, and what is told here is not told by CI health", async () => {
  const w = await world();
  const m = w.minion('a');
  await going(w, [m.id, UI]);
  w.alerted = w.ci({ branch: 'main', conclusion: 'failure' }, BREAK).id;
  w.runs.push(w.runs.shift()!); // the check's run stays newest
  w.end('failure', BREAK);
  await w.tick();
  w.end('failure', BREAK);
  await w.tick();
  assert.deepEqual(tos(w), [`#${m.id}`]);
  const p = w.store.getProject(w.project)!;
  const same = w.ci({ branch: 'main', conclusion: 'failure' }, BREAK);
  const other = w.ci({ branch: 'main', conclusion: 'failure' }, 'FAIL app/x.test.ts > y');
  assert.equal(await w.check.heard(p, 'ci.yml', same.id), true);
  assert.equal(await w.check.heard(p, 'ci.yml', other.id), false);
  assert.equal(await w.check.heard(p, 'other.yml', same.id), false);
  w.now += MIN;
  w.ci({ branch: 'main' }); // fixed
  const again = w.ci({ branch: 'main', conclusion: 'failure' }, BREAK);
  assert.equal(await w.check.heard(p, 'ci.yml', again.id), false, 'a new break of the same test');
  const o = await world();
  await going(o, [o.minion('a').id, UI]);
  o.alerted = o.ci({ branch: 'main', conclusion: 'failure' }, 'FAIL app/x.test.ts > y').id;
  o.runs.push(o.runs.shift()!);
  o.end('failure', BREAK);
  await o.tick();
  o.end('failure', BREAK);
  await o.tick();
  assert.equal(o.sent.length, 2, "an alert for another failure doesn't stand in");
});
