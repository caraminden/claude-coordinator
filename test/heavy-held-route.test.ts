// #2538: the ship scripts' pool_waits (#2523) ask GET /api/heavy/held on the app's own address (127.0.0.1:8573). With
// machines on an address of their own (MACHINES_URL, as on perigee), every other agent route refuses there with 403, which
// land.sh read as "not held", so ships waiting for room on a busy machine parked anyway. The held check answers on both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { HeavyPlacer } from '../src/heavy-place.ts';
import { heavyNow } from '../src/heavy-now.ts';
import { heavyRoutes } from '../src/routes/heavy.ts';
import { agentRoutes, machineRoutes } from '../src/routes/machines.ts';
import type { Route } from '../src/http.ts';
import { fake } from './typed.ts';

type Ctx = Parameters<Route['handler']>[0];

async function ask(route: Route, app: Ctx['app']) {
  let body = '';
  const res: Ctx['res'] = fake<Ctx['res']>({
    headersSent: false,
    setHeader: () => res,
    writeHead: () => res,
    end: (b?: unknown) => ((body = String(b ?? '')), res),
  });
  const url = new URL('http://127.0.0.1:8573/api/heavy/held?repo=caraminden/theory-of-crafting&run=46554597067');
  await route.handler(fake<Ctx>({ res, url, app, params: {} }));
  return JSON.parse(body) as { held: boolean };
}

test("the pool's held check answers on the app's own address even when machines have their own (#2538)", async () => {
  const asked: [string, number | undefined][] = [];
  const app = fake<Ctx['app']>({ machinesUrl: new URL('http://perigee.tail59477f.ts.net:8574'), pool: fake<NonNullable<Ctx['app']['pool']>>({ holds: (repo: string, run?: number) => (asked.push([repo, run]), true) }) });
  const onApp = machineRoutes.filter((r) => r.path === '/api/heavy/held');
  assert.equal(onApp.length, 1, 'served once on the app address');
  assert.deepEqual(await ask(onApp[0], app), { held: true });
  assert.deepEqual(asked, [['caraminden/theory-of-crafting', 46554597067]]);
  assert.ok(
    agentRoutes.some((r) => r.path === '/api/heavy/held'),
    "still on the machines' address, for tools/heavy-ci.ts",
  );
  // Every other agent route still refuses on the app address.
  const join = machineRoutes.find((r) => r.path === '/api/machines/join')!;
  await assert.rejects(
    Promise.resolve().then(() => join.handler(fake<Ctx>({ url: new URL('http://x/'), app, params: {} }))),
    /Machines connect at/,
  );
});

test("a PC's agent saying its run is going is counted and shown running, on a full PC after a restart (#2884)", async () => {
  const heavy = new HeavyPlacer({ fits: () => false, owner: () => null, quiet: () => [], now: Date.now });
  const app = fake<Ctx['app']>({ heavy, machines: fake<Ctx['app']['machines']>({ authenticate: () => fake<NonNullable<ReturnType<Ctx['app']['machines']['authenticate']>>>({ id: 3 }) }) });
  const route = heavyRoutes.find((r) => r.path === '/api/machines/heavy')!;
  const post = async (body: object) => {
    let answer = '';
    const res: Ctx['res'] = fake<Ctx['res']>({ headersSent: false, setHeader: () => res, writeHead: () => res, end: (b?: unknown) => ((answer = String(b ?? '')), res) });
    const sent = Readable.from([Buffer.from(JSON.stringify(body))]);
    const req = fake<Ctx['req']>({ headers: { 'content-type': 'application/json' }, [Symbol.asyncIterator]: () => sent[Symbol.asyncIterator]() });
    await route.handler(fake<Ctx>({ req, res, app, params: {} }));
    return JSON.parse(answer) as { go: string };
  };
  assert.deepEqual(await post({ op: 'ask', key: 'ran', label: 'ran', running: true }), { go: 'start' });
  assert.deepEqual(await post({ op: 'ask', key: 'queued', label: 'queued' }), { go: 'wait' }, 'an older agent, or a waiting run');
  const shown = heavyNow({ perigee: { holders: [], waiters: [] }, machines: [{ id: 3, name: 'desk' }], jobs: [], windows: (id) => heavy.on(id), waits: () => null, scheme: () => '', canSee: () => true, owns: () => true });
  assert.deepEqual(
    shown.machines[0].jobs.map((j) => [j.what, j.waiting]),
    [
      ['ran', null],
      ['queued', 'no room yet'],
    ],
  );
});
