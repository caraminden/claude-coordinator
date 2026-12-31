// The lend paste (friends' PCs F8; Cara, 2026-11-29, take B "One paste, nothing to install first", and "also make this
// work to update existing machine connections"): one line in normal PowerShell sets up a new Windows PC with a join code,
// or updates a connected one in place with the token it already holds. These serve that script (tools/lend/lend.ps1,
// with its header and the agent's task lines) and its admin step, and keep what each step said, so the Connect page and
// Update this PC show it live. After a WSL restart the paste runs again at sign-in and Set up runs again on what waited.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { managesMachine } from '../access.ts';
import type { Machine, Store } from '../db.ts';
import { HttpError, json, publicOrigin, readJson, type Ctx, type Route } from '../http.ts';
import { JOIN_CODE } from '../machine-join.ts';
import { machineRelinkWindows } from '../../public/machine-setup.js';
import { testBoxAgentRoutes, testBoxRoutes } from './test-box.ts';

const LEND = join(import.meta.dirname, '..', '..', 'tools', 'lend');
const NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;
/** Where the agent's task lines go in lend.ps1. */
export const AGENT_TASK = '# AGENT-TASK';

export type LendStep = { key: string; state: 'running' | 'ok' | 'warn' | 'fail'; text: string };
/** `app`: the desktop app's Set up this PC ran it, not a paste. */
export type LendProgress = { steps: LendStep[]; done: boolean; resume: boolean; update: boolean; app: boolean; at: number };
const STATES = ['running', 'ok', 'warn', 'fail'] as const;
const MAX_STEPS = 30;

/** What each machine's last paste said, in memory: a restart of Citadel loses it, and the next paste says it again. One that waits on the PC's restart is kept, for the desktop app's note of it (#3038). */
const progress = new Map<number, LendProgress>();
const waitKey = (machineId: number) => `lend_restart:${machineId}`;
const lendProgress = (store: Store, machineId: number): LendProgress | null => progress.get(machineId) ?? store.getSetting<LendProgress>(waitKey(machineId)) ?? null;
function keepLend(store: Store, machineId: number, p: LendProgress) {
  progress.set(machineId, p);
  if (!p.done) return;
  if (p.steps.at(-1)?.key === 'restart') store.setSetting(waitKey(machineId), p);
  else store.deleteSetting(waitKey(machineId));
}
/** Whether a paste is still at work (silent for 15 minutes, its window was closed: WSL's install is its longest step), or waits for its owner to restart the PC. */
export const atWork = (p: LendProgress, now: number) => (p.done ? p.steps.at(-1)?.key === 'restart' : now - p.at < 15 * 60_000);
export const lending = (machineId: number): boolean => {
  const p = progress.get(machineId);
  return !!p && atWork(p, Date.now());
};
/** For a machine that goes: ids are reused. */
export function forgetLend(store: Store, machineId: number) {
  progress.delete(machineId);
  store.deleteSetting(waitKey(machineId));
}

/** A paste's word on its steps, kept only when it is that: known states, short plain text, a few steps. */
export function cleanLend(body: Record<string, unknown>, now = Date.now()): LendProgress {
  if (!Array.isArray(body.steps)) throw new HttpError(400, 'steps must be a list');
  const steps = body.steps.slice(0, MAX_STEPS).flatMap((s): LendStep[] => {
    const v = (s ?? {}) as Record<string, unknown>;
    const state = STATES.find((x) => x === v.state);
    const key = typeof v.key === 'string' && /^[a-z-]{1,20}$/.test(v.key) ? v.key : null;
    const text =
      typeof v.text === 'string'
        ? v.text
            .replace(/[\x00-\x1f\x7f]/g, ' ')
            .trim()
            .slice(0, 300)
        : '';
    return state && key && text ? [{ key, state, text }] : [];
  });
  return { steps, done: body.done === true, resume: body.resume === true, update: body.update === true, app: body.app === true, at: now };
}

/**
 * Whether a paste's last word sets roles up again, one at a time: its run at sign-in after the WSL restart (what waited
 * on WSL), and an Update this PC (every role on, which updates its helper). Not a new PC's, whose roles the Connect
 * wizard sets up, nor one waiting on a restart, nor a run with a failed step: what stopped it would stop each Set up too.
 */
export const resumes = (p: LendProgress): boolean => p.done && (p.resume || p.update) && p.steps.at(-1)?.key !== 'restart' && !p.steps.some((s) => s.state === 'fail');

/** A value for the script's header, in single quotes: each is checked to plain characters first. */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * The paste for a new PC (`code`) or an update of `machine` (`machineId`: its id, which starts its token, for a PC renamed since it
 * joined), with `resume` for its run at sign-in after a restart, `app` for the desktop app's Set up this PC (#3038: each step a line it
 * reads), or `fix` for its Fix it (#3036: that, and the connection only): the header, then lend.ps1 with the agent's task lines in (`task`: a test's stand-in). Plain ASCII, for Windows PowerShell 5.1.
 */
export async function lendScript(o: { url: string; code?: string | null; machine?: string | null; machineId?: number | null; resume?: boolean; box?: boolean; app?: boolean; fix?: boolean; node?: string; task?: string }): Promise<string> {
  const node = o.node ?? process.version;
  if (!/^v\d+\.\d+\.\d+$/.test(node)) throw new Error(`no Node version to fetch: ${node}`);
  if (!/^https?:\/\/[A-Za-z0-9.:-]+$/.test(o.url)) throw new Error(`the address ${o.url} isn't one the script can hold`);
  const body = await readFile(join(LEND, 'lend.ps1'), 'utf8');
  if (!body.includes(AGENT_TASK)) throw new Error(`lend.ps1 has no ${AGENT_TASK} line`);
  const task = o.task ?? machineRelinkWindows(o.url);
  const head = [
    `$CitadelUrl = ${psq(o.url)}`,
    `$JoinCode = ${psq(o.code ?? '')}`,
    `$Machine = ${psq(o.machine ?? '')}`,
    `$MachineId = ${Number.isSafeInteger(o.machineId) ? o.machineId : 0}`,
    `$NodeVersion = ${psq(node)}`,
    `$Resume = $${o.resume ? 'true' : 'false'}`,
    `$Box = $${o.box ? 'true' : 'false'}`,
    `$App = $${o.app || o.fix ? 'true' : 'false'}`,
    `$Fix = $${o.fix ? 'true' : 'false'}`,
  ];
  // A function replacement, so a `$&` or `$'` in the task lines stays as written.
  return `${head.join('\r\n')}\r\n${body.replace(AGENT_TASK, () => task)}`.replace(/\r?\n/g, '\r\n');
}

/** A script that only says why it can't go on, for a code or name that isn't one: the line's own catch is for the network. */
const refusal = (why: string) => `Write-Host ${psq(why)} -ForegroundColor Red\r\n`;

const sendScript = (res: Ctx['res'], text: string) => {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
  res.end(body);
};

/** The machines' own address, as the joins route gives it to the page. */
const machinesOrigin = (ctx: Ctx) => ctx.app.machinesUrl?.origin ?? publicOrigin(ctx.req, ctx.app.preview);

/** The update of the PC called `name`. Its id isn't secret (the token's secret part is the rest); a name no machine has gets 0 and finds its task by name only. */
const updateScript = (ctx: Ctx, name: string, how: { resume?: boolean; app?: boolean; fix?: boolean }) => lendScript({ url: machinesOrigin(ctx), machine: name, machineId: ctx.app.store.listMachines().find((m) => m.name === name)?.id ?? null, ...how });

/** A route a machine's agent (here, its paste) calls with its token, as routes/role-setup.ts's. */
const agent = (method: string, path: string, handler: (ctx: Ctx, machine: Machine) => unknown): Route => ({
  method,
  path,
  who: 'machine',
  handler(ctx) {
    const machine = ctx.app.machines.authenticate(ctx.req);
    if (!machine) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
    return handler(ctx, machine);
  },
});

/** On the machines' address, in routes/machines.ts's agentRoutes (through role-setup.ts's). Nothing they serve is secret. */
export const lendAgentRoutes: Route[] = [
  // The paste after a restart asks this until Tailscale is up.
  { method: 'GET', path: '/lend/ping', who: 'anyone', handler: ({ res }) => sendScript(res, 'ok') },
  {
    method: 'GET',
    path: '/lend/admin.ps1',
    who: 'anyone',
    async handler({ res }) {
      sendScript(res, (await readFile(join(LEND, 'lend-admin.ps1'), 'utf8')).replace(/\r?\n/g, '\r\n'));
    },
  },
  // An update, and its run at sign-in after a restart: the script holds no token, which it reads from the task it replaces.
  ...(['/lend/pc/:name', '/lend/pc/:name/resume'] as const).map(
    (path): Route => ({
      method: 'GET',
      path,
      who: 'anyone',
      async handler(ctx) {
        const name = ctx.params.name ?? '';
        if (!NAME.test(name)) return sendScript(ctx.res, refusal("That isn't a machine's update line: copy it again from Update this PC on its card."));
        return sendScript(ctx.res, await updateScript(ctx, name, { resume: path.endsWith('/resume') }));
      },
    }),
  ),
  {
    // A new PC: the code is used when the paste's agent joins with it (POST /api/machines/join), not here.
    method: 'GET',
    path: '/lend/:code',
    who: 'anyone',
    async handler(ctx) {
      const code = ctx.params.code ?? '';
      if (!JOIN_CODE.test(code)) return sendScript(ctx.res, refusal("That isn't a join code: copy the whole line from Connect a computer again."));
      // ?box: run inside a test box by its host's SYSTEM task (F10, tools/win-test-box/box-host.ps1), already as administrator.
      return sendScript(ctx.res, await lendScript({ url: machinesOrigin(ctx), code, box: ctx.url.searchParams.has('box') }));
    },
  },
  agent('POST', '/api/machines/lend', async ({ req, res, app }, machine) => {
    const p = cleanLend(await readJson(req, 50_000));
    // The app's Set up this PC on a row that was here before (Windows put on again): every role that is on is set up again, the restart for WSL between or not.
    const again = app.store.rejoined(machine.id);
    if (again) p.update = true;
    keepLend(app.store, machine.id, p);
    const resumed = resumes(p) ? (app.machines.roleSetups?.resume(machine, { all: again || !p.resume }) ?? []) : [];
    return json(res, 202, { resumed });
  }),
  ...testBoxAgentRoutes,
];

const people = { who: ['person'], refuse: 'Only people manage machines' } as const;

export const lendRoutes: Route[] = [
  {
    // Update this PC: the address its line fetches from, and what the PC's last paste said.
    method: 'GET',
    path: '/api/machines/:machine/lend',
    ...people,
    handler(ctx) {
      const { res, machine, session, app } = ctx;
      if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
      return json(res, 200, { agent_url: machinesOrigin(ctx), name: machine.name, progress: lendProgress(app.store, machine.id) });
    },
  },
  {
    // The desktop app's Fix it (#3036): the update script, only its connection part. On Citadel's own address, as the app asks
    // with its window's sign-in; it holds no secret. A preview's would move the PC's connection onto the preview.
    method: 'GET',
    path: '/api/connection/:name/fix',
    ...people,
    async handler(ctx) {
      if (ctx.app.preview) throw new HttpError(403, 'Machines connect to the live app, not a preview');
      const name = ctx.params.name ?? '';
      if (!NAME.test(name)) throw new HttpError(404, 'No such machine');
      return sendScript(ctx.res, await updateScript(ctx, name, { fix: true }));
    },
  },
  {
    // The desktop app's Set up this PC (#3038): the paste's script, for a join code the page just made, or for the name of the
    // connection a setup that stopped part way left on the PC. Where and for whom: as Fix it's above.
    method: 'GET',
    path: '/api/connection/:name/setup',
    ...people,
    async handler(ctx) {
      if (ctx.app.preview) throw new HttpError(403, 'Machines connect to the live app, not a preview');
      const who = ctx.params.name ?? '';
      if (JOIN_CODE.test(who)) return sendScript(ctx.res, await lendScript({ url: machinesOrigin(ctx), code: who, app: true }));
      if (!NAME.test(who)) throw new HttpError(404, 'No such machine');
      return sendScript(ctx.res, await updateScript(ctx, who, { app: true }));
    },
  },
  ...testBoxRoutes,
];
