// The Windows test box Citadel makes on a lent PC (friends' PCs F10, src/test-box.ts): its owner's tick, and its agent's
// ask each minute for what the box should be. In routes/machine-lend.ts's lists, beside the lend paste it builds on.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { managesMachine } from '../access.ts';
import { filesVersion, type RunnerManifest } from '../ci-runner.ts';
import type { Machine } from '../db.ts';
import { HttpError, json, ownWrites, readJson, type App, type Ctx, type Route } from '../http.ts';
import { makeJoin } from '../machine-join.ts';
import { boxCannot, boxKey, boxName, boxRow, boxStatus, cleanKit, cleanStatus, holdKey, setBoxStatus, setKitStatus, wantOf, type BoxHold, type BoxSetting } from '../test-box.ts';

/** A join code for the box's own row, made when the PC says the box is ready to join and kept a while: codes last 15 minutes. */
const codes = new Map<number, { code: string; at: number }>();
const CODE_KEEP_MS = 10 * 60_000;

/** What the box's routes use of the app: its tests hand in only this. */
export type BoxApp = Pick<App, 'store' | 'broadcast'> & { machines: Pick<App['machines'], 'list'>; testBoxes?: Pick<NonNullable<App['testBoxes']>, 'want' | 'boxHold'> };

const broadcast = async (app: BoxApp) => {
  await ownWrites();
  app.broadcast({ type: 'machines', machines: app.machines.list() });
};

/** The PC's agent: what its SYSTEM task last said about the box in, what the box should be out. */
export async function boxAsk(app: BoxApp, host: Machine, body: Record<string, unknown>, now = Date.now(), drop: (m: Machine) => Promise<void>) {
  const status = cleanStatus(body.status, now);
  const was = boxStatus(host.id);
  setBoxStatus(host.id, status);
  // No kit line at all: the agent couldn't read it this minute (mid-swap), so the last word stands.
  const kitMoved = 'kit' in body && setKitStatus(host.id, cleanKit(body.kit, now));
  const key = boxKey(host.id);
  let s = app.store.getSetting<BoxSetting>(key);
  let box = boxRow(app.store, host, s);
  let moved = was?.state !== status.state || kitMoved;
  // Its row removed on the Machines page while wanted: that takes the box away too.
  if (s?.on && s.box !== null && !box) app.store.setSetting(key, (s = { ...s, on: false }));
  // Taken away: once the PC says no box is there, its row goes and nothing is kept.
  if (s && !s.on && ['none', 'no-task', 'cannot'].includes(status.state)) {
    if (box) await drop(box);
    app.store.deleteSetting(key);
    app.store.deleteSetting(holdKey(host.id));
    codes.delete(host.id);
    [s, box, moved] = [null, undefined, true];
  }
  const held = app.store.getSetting<BoxHold>(holdKey(host.id))?.until;
  const want = app.testBoxes?.want(host.id, s, status.state) ?? wantOf(s, null);
  // Held or let go: its card and the box's own say so.
  moved ||= held !== app.store.getSetting<BoxHold>(holdKey(host.id))?.until;
  let code: string | null = null;
  if (want !== 'off' && box && status.state === 'joining') {
    const kept = codes.get(host.id);
    if (kept && now - kept.at < CODE_KEEP_MS) code = kept.code;
    else {
      code = makeJoin(app.store, { uid: host.owner_id, name: `${host.name}'s test box` }, host.owner_id, box, now).code;
      codes.set(host.id, { code, at: now });
    }
  } else codes.delete(host.id);
  if (moved) await broadcast(app);
  return { want, name: box?.name ?? null, code };
}

/** Its owner ticks or unticks the box: ticking makes its row (a VM of the PC, lending the screen and CI as the PC lends CI). */
export function boxTick(app: BoxApp, host: Machine, on: boolean, by: string, now = Date.now()) {
  const key = boxKey(host.id);
  const s = app.store.getSetting<BoxSetting>(key);
  if (!on) {
    if (s) app.store.setSetting(key, { ...s, on: false, by, at: now } satisfies BoxSetting);
    return;
  }
  const cannot = boxCannot(host, boxStatus(host.id));
  if (cannot) throw new HttpError(409, cannot);
  if (host.owner_id === null) throw new HttpError(409, `${host.name} has no owner to own its test box`);
  let box = boxRow(app.store, host, s);
  if (!box) {
    const names = new Set(app.store.listMachines().map((m) => m.name));
    box = app.store.createMachine(
      boxName(host.name, (n) => names.has(n)),
      '',
      by,
      host.owner_id,
    );
    app.store.linkMachineVm(box.id, host.id);
    const ci = app.store.machineRoles(host.id).find((r) => r.role === 'ci');
    // Lent as the PC's CI is: to every scheme (caps.every_scheme, so it follows new ones too) and to everyone's turns there
    // (caps.everyone), or its desktop jobs wait on a lend card (#2388's run, Nov 29).
    for (const role of ['screen', 'ci'] as const) app.store.setMachineRole(box.id, role, { on: true, projects: ci?.projects ?? [], everyScheme: ci?.caps.every_scheme ? ci.projects : undefined, ...(ci?.caps.everyone ? { caps: { everyone: true } } : {}) });
  }
  app.store.setSetting(key, { on: true, box: box.id, by, at: now } satisfies BoxSetting);
}

/** The kit's files the admin step copies to the PC for its SYSTEM task (tools/lend/lend-admin.ps1). */
export const KIT_FILES = ['box-host.ps1', 'new-test-box.ps1', 'remove-test-box.ps1', 'guest-setup.ps1', 'stay-signed-in.ps1', 'add-scheme.ps1', 'screen-lock.ps1', 'screen-sweep.ps1', 'gpu-host.ps1', 'gpu.ps1'];
const KIT = join(import.meta.dirname, '..', '..', 'tools', 'win-test-box');

/** A kit file as it is served: CRLF, which Windows PowerShell 5.1 wants, so its hash is the served body's. */
const kitBody = async (file: string) => Buffer.from((await readFile(join(KIT, file), 'utf8')).replace(/\r?\n/g, '\r\n'), 'utf8');

/** Each kit file's SHA-256 as served, and their version: box-host.ps1's Update-Kit fetches those that differ (#2584). */
export async function kitManifest(keepMs = 0, now = Date.now()): Promise<RunnerManifest> {
  if (memo && now - memo.at < keepMs) return memo.manifest;
  const files: Record<string, string> = {};
  for (const f of KIT_FILES)
    files[f] = createHash('sha256')
      .update(await kitBody(f))
      .digest('hex');
  memo = { manifest: { version: filesVersion(files), files }, at: now };
  return memo.manifest;
}
let memo: { manifest: RunnerManifest; at: number } | null = null;
/** Every lent PC's agent asks each minute, so its answer's kit version is hashed at most this often; the manifest the
 * updater fetches is always fresh. Never once at start: a deploy that changes only tools/ reloads without a restart. */
const ASK_MANIFEST_KEEP_MS = 10_000;

/** On the machines' address: the kit for anyone (nothing in it is secret), the box's ask with the PC's own token. */
export const testBoxAgentRoutes: Route[] = [
  {
    method: 'GET',
    path: '/lend/test-box/:file',
    who: 'anyone',
    async handler({ res, params }) {
      const file = params.file ?? '';
      if (file === 'manifest.json') return json(res, 200, await kitManifest(), { 'Cache-Control': 'no-store' });
      if (!KIT_FILES.includes(file)) throw new HttpError(404, 'No such file in the test box kit');
      const body = await kitBody(file);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
      res.end(body);
    },
  },
  {
    method: 'POST',
    path: '/api/machines/test-box',
    who: 'machine',
    async handler({ req, res, app }) {
      const host = app.machines.authenticate(req);
      if (!host) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
      const said = await boxAsk(app, host, await readJson(req, 4_000), Date.now(), async (m) => (await import('./machines.ts')).dropMachine(app, m));
      // The kit's version as Citadel serves it: the agent starts the hourly look early when its PC's kit differs (#2584).
      return json(res, 200, { ...said, kit: (await kitManifest(ASK_MANIFEST_KEEP_MS)).version });
    },
  },
];

export const testBoxRoutes: Route[] = [
  {
    method: 'PUT',
    path: '/api/machines/:machine/test-box',
    who: ['person'],
    refuse: 'Only people manage machines',
    async handler(ctx: Ctx) {
      const { req, res, app, machine, session } = ctx;
      if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
      const { on } = await readJson(req, 1_000);
      if (typeof on !== 'boolean') throw new HttpError(400, 'on must be true or false');
      boxTick(app, machine, on, session.name);
      await broadcast(app);
      return json(res, 200, { machine: app.machines.view(app.store.getMachine(machine.id)!) });
    },
  },
];
