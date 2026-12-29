// The desktop app's word on the PC it runs on (#3035): its connection's name from the scheduled tasks, why Citadel can't
// load, the tray's dot and menu, who may ask the app for any of it, and how the page works out the state they show.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const need = createRequire(import.meta.url);
const { connectionNames, cpuBetween } = need('../desktop/this-pc.cjs');
const { failed, fromOwnPage, gone, tailscaleState, whyNot } = need('../desktop/reach.cjs');
const { cleanState, drawDot, menuOf } = need('../desktop/tray.cjs');

test("the connection's name comes from its scheduled task, once for both of its tasks, and nothing else in the list counts", () => {
  const csv = ['"\\Coordinator agent (caras-laptop)","12/28/2026 2:20:00 PM","Running"', '"\\Coordinator agent (caras-laptop) at boot","N/A","Ready"', '"\\Microsoft\\Windows\\Coordinator agent (fake)","N/A","Ready"', '"\\OneDrive (x)","N/A","Ready"'].join('\r\n');
  assert.deepEqual(connectionNames(csv), ['caras-laptop']);
  assert.deepEqual(connectionNames(''), []);
});

test('CPU is the busy share between two readings, and unknown on the first', () => {
  const core = (user: number, idle: number) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } });
  assert.equal(cpuBetween(null, [core(1, 1)]), null);
  assert.equal(cpuBetween([core(0, 0), core(0, 0)], [core(50, 50), core(0, 100)]), 25);
});

test('why Citadel is out of reach: the internet first, then Tailscale, then Citadel itself', async () => {
  const say = (internet: boolean, tailscale: string) => whyNot({ internet: async () => internet, tailscale: async () => tailscale });
  assert.equal(await say(false, 'signed-out'), 'internet');
  assert.equal(await say(true, 'signed-out'), 'signed-out');
  assert.equal(await say(true, 'stopped'), 'stopped');
  assert.equal(await say(true, 'up'), 'citadel');
  assert.equal(tailscaleState('{"BackendState":"Running"}'), 'up');
  assert.equal(tailscaleState('{"BackendState":"NeedsLogin"}'), 'signed-out');
  assert.equal(tailscaleState('{"BackendState":"Stopped"}'), 'stopped');
  assert.equal(tailscaleState('failed to connect to local Tailscale service'), 'stopped');
});

test('a load the app cancelled is no failure, and a proxy with nothing behind it is one', () => {
  assert.equal(failed(-3), false);
  assert.equal(failed(-105), true);
  assert.deepEqual([502, 503, 504, 200, 401, 500].map(gone), [true, true, true, false, false, false]);
});

test("the tray takes only a known tone and short lines from the page, and drops a call it doesn't know", () => {
  assert.deepEqual(cleanState({ tone: 'ok', word: ' Connected\n', line: 'x'.repeat(200), pause: 'rm -rf', extra: 1 }), { tone: 'ok', word: 'Connected', line: 'x'.repeat(80), pause: null });
  for (const bad of [null, 'ok', {}, { tone: 'constructor', word: 'x' }, { tone: 'ok', word: 7 }, { tone: 'ok', word: '' }]) assert.equal(cleanState(bad), null);
});

test("the tray's menu offers the pause choices or Resume, and says quitting leaves the PC connected", () => {
  const asked: unknown[] = [];
  const on = { pause: (k: unknown) => asked.push(k), open: () => {}, quit: () => {}, tailscale: () => asked.push('tailscale') };
  type Item = { label?: string; click?: () => void };
  const labels = (state: unknown, linked = true) => (menuOf(state, on, linked) as Item[]).flatMap((i) => i.label?.trim() ?? []);
  assert.deepEqual(labels({ tone: 'ok', word: 'Connected', line: '', pause: 'pause' }), ['Connected', 'Pause this PC', 'For 1 hour', 'Until 8 AM', 'Until I resume', 'Open Citadel', 'Quit (this PC stays connected)']);
  assert.deepEqual(labels({ tone: 'paused', word: 'Paused', line: '', pause: 'resume' }), ['Paused', 'Resume now', 'Open Citadel', 'Quit (this PC stays connected)']);
  assert.deepEqual(labels(null), ['Open Citadel', 'Quit (this PC stays connected)']);
  assert.deepEqual(labels(null, false), ['Open Citadel', 'Quit Citadel']);
  assert.deepEqual(labels({ tone: 'trouble', word: 'Can’t reach Citadel', line: 'Tailscale is off', pause: null, tailscale: true }).slice(1, 3), ['Tailscale is off', 'Open Tailscale']);
  assert.deepEqual(labels({ tone: 'trouble', word: 'Not connected', line: '', pause: null, fix: true }).slice(0, 2), ['Not connected', 'Fix it']);
  assert.deepEqual([cleanState({ tone: 'trouble', word: 'x', fix: true })!.fix, 'fix' in cleanState({ tone: 'trouble', word: 'x', fix: 'cmd' })!], [true, false]);
  assert.equal('tailscale' in cleanState({ tone: 'ok', word: 'x', tailscale: true })!, false);
  for (const i of menuOf({ tone: 'ok', word: 'x', line: '', pause: 'pause' }, on, true) as Item[]) if (/hour|8 AM|resume/.test(i.label ?? '')) i.click?.();
  assert.deepEqual(asked, ['hour', 'morning', 'resumed']);
});

test('the dot is drawn in its colour at the lower right, and the rest of the icon stays', () => {
  const size = 16;
  const at = (b: Buffer, x: number, y: number) => [...b.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
  const b = drawDot(Buffer.alloc(size * size * 4, 9), size, 'trouble');
  assert.deepEqual(at(b, 11, 11), [38, 38, 220, 255]);
  assert.deepEqual(at(b, 2, 2), [9, 9, 9, 9]);
});

test("only Citadel's own top page, or the app's built-in one, gets an answer from the app", () => {
  const page = 'file:///C:/app/offline.html';
  assert.equal(fromOwnPage({ url: page, parent: null }, page), true);
  assert.equal(fromOwnPage({ url: page, parent: {} }, page), false);
  assert.equal(fromOwnPage({ url: 'https://citadel.zip/c/', parent: null }, page), false);
  assert.equal(fromOwnPage(null, page), false);
  const main = readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  for (const channel of ['this-pc', 'start-with-windows', 'tray-state', 'why-offline', 'open-tailscale', 'fix-pc', 'pc-log', 'setup-pc', 'restart-pc']) {
    const body = main.split(new RegExp(`ipcMain\\.(?:on|handle)\\('citadel:${channel}'`))[1]?.split('ipcMain.')[0] ?? '';
    assert.match(body, /fromCitadel\(e\.senderFrame, START\)|fromOffline\(e\)|await ofThisPc\(e, name\)/, channel);
  }
  // Every file the app needs is in its zip.
  const packed = /cp "\$here"\/\{([^}]+)\}/.exec(readFileSync(new URL('../desktop/build.sh', import.meta.url), 'utf8'))![1].split(',');
  for (const [, file] of main.matchAll(/(?:require\('\.\/|__dirname, ')([\w.-]+)'/g)) assert.ok(packed.includes(file), file);
});

test("Fix it and its log answer only Citadel's own top page, for one of this PC's connections", async () => {
  const handlers: Record<string, (e: object, name: string) => Promise<unknown>> = {};
  const nothing = () => {};
  const fixed: string[] = [];
  const stubs: Record<string, object> = {
    electron: {
      app: { requestSingleInstanceLock: () => false, quit: nothing, setAppUserModelId: nothing, on: nothing },
      Menu: { setApplicationMenu: nothing },
      ipcMain: { handle: (channel: string, f: (typeof handlers)[string]) => (handlers[channel] = f), on: nothing },
    },
    './this-pc.cjs': { thisPc: () => async () => ({ names: ['box'] }) },
    './connect-script.cjs': { connectScript: () => ({ run: (name: string) => fixed.push(`run ${name}`), log: (name: string) => fixed.push(`log ${name}`) }) },
  };
  const Module = need('node:module');
  const load = Module._load;
  Module._load = (request: string, ...rest: unknown[]) => stubs[request] ?? load(request, ...rest);
  const url = process.env.CITADEL_URL;
  delete process.env.CITADEL_URL; // main.cjs reads it as it loads
  try {
    need('../desktop/main.cjs');
  } finally {
    Module._load = load;
    if (url !== undefined) process.env.CITADEL_URL = url;
  }
  const from = (url: string, parent: object | null = null) => ({ senderFrame: { url, parent } });
  const own = from('https://citadel.zip/c/');
  // Another site, an app's page on Citadel's own address, and a frame inside Citadel's page.
  const strangers = [from('https://evil.example/c/'), from('https://citadel.zip/apps/x/'), from('https://citadel.zip/c/', {})];
  for (const channel of ['citadel:fix-pc', 'citadel:pc-log']) {
    const refused = channel === 'citadel:pc-log' ? null : false;
    for (const e of strangers) assert.equal(await handlers[channel](e, 'box'), refused, `${channel} ${e.senderFrame.url}`);
    assert.equal(await handlers[channel](own, 'other'), refused, channel);
    assert.deepEqual(fixed, []);
  }
  for (const channel of ['citadel:fix-pc', 'citadel:pc-log']) await handlers[channel](own, 'box');
  assert.deepEqual(fixed, ['run box', 'log box']);
});

test('the page finds this PC by its connection, then by its own name, and its state puts trouble before the rest', async () => {
  const { onlyCounts, pcRow, standing } = await import('../public/this-computer.js');
  const row = (name: string, owner_id: number, more = {}) => ({ name, owner_id, host: null, vms: [], ...more });
  const pc = { names: ['box'], host: 'BOX-PC' };
  assert.equal(pcRow([row('other', 1), row('box', 1)], pc, 1)?.name, 'box');
  assert.equal(pcRow([row('renamed', 1, { host: 'box-pc' })], pc, 1)?.name, 'renamed');
  assert.equal(pcRow([row('theirs', 2, { host: 'box-pc' }), row('mine', 1, { host: 'box-pc' })], { names: [], host: 'box-pc' }, 1)?.name, 'mine');
  assert.equal(pcRow([row('other', 1)], pc, 1), null);
  assert.equal(standing(null, null, { names: [] }).tone, 'none');
  type Row = NonNullable<Parameters<typeof standing>[0]>;
  const m = (more: Partial<Row>) => ({ id: 1, name: 'box', owner_id: 1, online: true, roles: [], paused: null, ...more }) as Row;
  assert.deepEqual([standing(m({ online: false, last_seen_at: Date.now() }), null, pc).tone, standing(m({ paused: ['ci'], paused_until: { until: 1, words: 'until 8:00 AM PST' } }), null, pc).word], ['trouble', 'Paused until 8:00 AM PST']);
  assert.equal(standing(m({ paused: ['ci'], roles: [{ role: 'gpu', on: true }] as Row['roles'] }), null, pc).word, 'Partly paused until resumed');
  assert.deepEqual(['Running 2 minions and 1 CI job', 'Running 1 CI job, not lending: on battery', 'No new minion starts here'].map(onlyCounts), [true, false, false]);
  // One not heard from does nothing, so there is nothing to pause.
  assert.equal(standing(m({ online: false, roles: [{ role: 'turns', on: true }] as Row['roles'] }), null, pc).pause, null);
});

test('an expired Claude login turns this PC amber and offers the sign-in, in the tray and on its card (#3037)', async () => {
  const { account } = await import('../public/base.js');
  const { standing } = await import('../public/this-computer.js');
  type Row = NonNullable<Parameters<typeof standing>[0]>;
  const m = (accounts: { n: number; there: string }[], more: Partial<Row> = {}) => ({ id: 1, name: 'box', owner_id: account?.id, online: true, roles: [{ role: 'turns', on: true }], paused: null, worker: { on: true, here: true, signs: true, accounts }, ...more }) as Row;
  const pc = { names: ['box'] };
  const one = standing(
    m([
      { n: 1, there: 'expired' },
      { n: 2, there: 'in' },
    ]),
    null,
    pc,
  );
  assert.deepEqual([one.tone, one.word, one.signin], ['needs', 'Needs a Claude sign-in', true]);
  assert.equal(standing(m([{ n: 1, there: 'in' }]), null, pc).signin, undefined);
  const paused = standing(m([{ n: 1, there: 'expired' }], { paused: ['ci'] }), null, pc);
  assert.deepEqual([paused.tone, paused.word, paused.signin], ['needs', 'Partly paused until resumed', true]);
  // Just fixed by Fix it, a login that is still expired is amber at once, not "Connected again".
  const fixed = { ...pc, steadyFor: 1, fix: { name: 'box', state: 'done', at: Date.now() } } as Parameters<typeof standing>[2];
  const still = standing(m([{ n: 1, there: 'expired' }]), null, fixed);
  assert.deepEqual([still.tone, still.signin], ['needs', true]);
  // A VM on it that needs a sign-in is the VM's row's to say, not this PC's.
  const vm = m([], { id: 2, name: 'vm', vm_of: 1, worker: { on: true, here: true, signs: true, image: { state: 'ready', text: '' }, accounts: [{ n: 1, there: 'out' }] } as Row['worker'] });
  assert.equal(standing(m([{ n: 1, there: 'in' }], { vms: [vm] }), null, pc).signin, undefined);
  // Never "your other login" with only one, and no sign-in offered where the page can't run it.
  assert.equal(standing(m([{ n: 1, there: 'expired' }]), null, pc).line, 'Your minions can’t start here');
  const old = standing(m([], { worker: { on: true, here: true, signs: false, accounts: [{ n: 1, there: 'expired' }] } as Row['worker'] }), null, pc);
  assert.deepEqual([old.tone, old.signin, old.row], ['needs', false, true]);
  assert.equal(standing(m([{ n: 1, there: 'expired' }], { online: false, last_seen_at: 1, worker: { on: true, here: false, accounts: [{ n: 1, there: 'expired' }] } as Row['worker'] }), null, pc).signin, undefined);
  assert.equal(standing(m([{ n: 1, there: 'expired' }], { owner_id: -1 }), null, pc).signin, undefined);
  // The tray keeps the flag, and lists the sign-in first.
  const asked: string[] = [];
  const state = cleanState({ ...one, signin: true })!;
  const items = menuOf(state, { signin: () => asked.push('signin'), pause: () => {}, open: () => {}, quit: () => {}, tailscale: () => {} }, true) as { label?: string; click?: () => void }[];
  items.find((i) => i.label === 'Sign in to Claude')?.click?.();
  assert.deepEqual(asked, ['signin']);
});
