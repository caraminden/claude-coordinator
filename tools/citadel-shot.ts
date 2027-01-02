// A marked screenshot of a Citadel page, for a step a person is asked to do there (#2449; Cara, 2026-11-29: "When a
// minion asks you to do something inside citadel, it should make a screenshot pointing at where it wants you to
// click"). On every turn's PATH as citadel-shot, in every scheme:
//
//   citadel-shot <route> <target>... [--as <login>] [--phone] [--step <line>]... [--alt <text>] [--out <dir>]
//
// route: a hash, as the chat links it ('#/p/2/machines', '#/p/2/t/394'). target: a CSS selector, or the visible
// text of what to click ('Lend'; 'text=Lend' when the text could pass for a selector). One target gets a box and an
// arrow; several get a box and a numbered pin each, in the order given. --step lines run first (ui-shot's verbs:
// click a menu open, open-drawer on a phone). It prints the markdown to paste, the picture with its marks
// (public/ui/marks.js, #960) and the page's link, and saves the PNG in the turn's files folder (the chat shows it).
//
// What it shoots: a copy of the live data, at the live checkout's code, signed in as the person (--as; else the
// minion's owner, as minionOwner reads it; else the first admin). Not live Citadel itself: that would take a real
// session of theirs. The copy is taken in one read transaction (copyDb, only open minions' chats), scrubbed as a
// preview's is, and served by server.ts in preview mode (no turns, no pushes) on a free loopback port. Its sign-in is a
// cookie signed with a secret made for this run, kept in memory; both go with the copy, which is deleted at the end.
// So nothing writes to the live database and no one's session token is used, printed or saved.
// A turn that can't see the live data has the server run this (src/host-check.ts shot): as the person whose ask it is,
// unless they see every scheme.
// An app's page (/apps/<name>/) is refused: its contraption's key opens only on the live server.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Mark } from '../public/ui/marks.js';
import { marksTitle } from '../public/ui/marks.js';
import { Auth } from '../src/auth.ts';
import { copyDb } from '../src/db-copy.ts';
import { freePort } from '../src/ports.ts';
import { previewEnv, scrub } from '../src/previews.ts';

const USAGE = "usage: citadel-shot <route> <target>... [--as <login>] [--phone] [--step <line>]... [--alt <text>] [--out <dir>]\n  e.g. citadel-shot '#/p/2/machines' Lend";
const MAX_TARGETS = 10; // a box and a pin each: marks.js draws at most 20 marks
const PAD = 6; // CSS px of room between the target and its box
const ARROW = 110; // CSS px
const BOOT_MS = 60_000;

export interface Opts {
  route: string;
  targets: string[];
  as?: string;
  width: number;
  steps: string[];
  alt?: string;
  out: string;
  code: string;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Opts {
  const o: Opts = {
    route: '',
    targets: [],
    width: 1440,
    steps: [],
    out: join(env.COORDINATOR_FILES_DIR || env.TMPDIR || '.', 'shots'),
    // The checkout whose server.ts shoots: the live one (as land.sh and deploy.sh name it).
    code: env.CITADEL_LIVE_CHECKOUT || join(homedir(), 'claude-coordinator'),
  };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--as') o.as = val();
    else if (a === '--phone') o.width = 390;
    else if (a === '--step') o.steps.push(val());
    else if (a === '--alt') o.alt = val();
    else if (a === '--out') o.out = resolve(val());
    else if (a === '--code') o.code = resolve(val());
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}\n${USAGE}`);
    else words.push(a);
  }
  const [route = '', ...targets] = words;
  if (route.startsWith('/apps/')) throw new Error("an app's page can't be shot from a copy of the data: its contraption's key opens only on the live server. Shoot Citadel's part (the app's tile, its settings) or the app's own dev copy, and say in your step that the shot is missing");
  if (!route.startsWith('#')) throw new Error(`the first word is the route, a hash like '#/p/2/machines'\n${USAGE}`);
  if (!targets.length) throw new Error(`say what to click: a selector or its visible text, after the route\n${USAGE}`);
  if (targets.length > MAX_TARGETS) throw new Error(`at most ${MAX_TARGETS} targets on one picture; split it into two shots`);
  return { ...o, route, targets };
}

type Rect = { x: number; y: number; w: number; h: number };

/** The marks for the targets' rects (CSS px of the viewport) on the picture, which is the viewport times `scale`. */
export function marksFor(rects: Rect[], view: { w: number; h: number; scale: number }): Mark[] {
  const { w: W, h: H, scale } = view;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const px = (p: { x: number; y: number }) => ({ x: Math.round(p.x) * scale, y: Math.round(p.y) * scale });
  const marks: Mark[] = [];
  rects.forEach((r, i) => {
    const a = { x: clamp(r.x - PAD, 0, W), y: clamp(r.y - PAD, 0, H) };
    const b = { x: clamp(r.x + r.w + PAD, 0, W), y: clamp(r.y + r.h + PAD, 0, H) };
    marks.push({ tool: 'box', colour: 'red', pts: [px(a), px(b)] });
    if (rects.length > 1) {
      marks.push({ tool: 'pin', colour: 'red', n: i + 1, pts: [px({ x: clamp(a.x - 12, 14, W - 14), y: clamp(a.y - 12, 14, H - 14) })] });
      return;
    }
    // One target: an arrow from the side with room (toward the picture's middle), its head just off the box.
    const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    let dx = W / 2 - c.x;
    let dy = H / 2 - c.y;
    const len = Math.hypot(dx, dy);
    [dx, dy] = len < 1 ? [-Math.SQRT1_2, Math.SQRT1_2] : [dx / len, dy / len];
    // How far along (dx, dy) the box's edge is from its centre, then a little gap.
    const edge = Math.min(dx ? (b.x - a.x) / 2 / Math.abs(dx) : Infinity, dy ? (b.y - a.y) / 2 / Math.abs(dy) : Infinity) + 4;
    const head = { x: clamp(c.x + dx * edge, 0, W), y: clamp(c.y + dy * edge, 0, H) };
    const tail = { x: clamp(head.x + dx * ARROW, 0, W), y: clamp(head.y + dy * ARROW, 0, H) };
    marks.push({ tool: 'arrow', colour: 'red', pts: [px(tail), px(head)] });
  });
  return marks;
}

/** The targets (by index) whose middle is off the picture: a pin for one would point at nothing there. */
export function offScreen(rects: Rect[], view: { w: number; h: number }): number[] {
  return rects.flatMap((r, i) => {
    const [x, y] = [r.x + r.w / 2, r.y + r.h / 2];
    return x < 0 || y < 0 || x > view.w || y > view.h ? [i] : [];
  });
}

/** The markdown to paste: the picture with its marks, then the page's link (a hash the chat opens). */
export function markdownLine(s: { file: string; alt: string; w: number; h: number; marks: Mark[]; route: string }): string {
  const alt = s.alt.replace(/"/g, "'").replace(/\[/g, '(').replace(/\]/g, ')');
  return `![${alt}](${s.file} "${marksTitle(s.w, s.h, s.marks)}")\n[Open the page](${s.route})`;
}

/** A PNG's width and height, from its IHDR chunk. */
export function pngSize(buf: Buffer): { w: number; h: number } {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('not a PNG');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

// Run in the page: find each target (a selector, else the smallest visible element whose text, label or title is
// it, exactly before partly; a match inside a button or link marks the button), keep them for re-measuring, and say
// how many matched.
const FIND = `(targets) => {
  const vis = (el) => el.getClientRects().length > 0 && (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const said = (el) => [el.innerText, el.getAttribute('aria-label'), el.getAttribute('title'), el.value].map(norm);
  const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
  const lift = (el) => el.closest('button, a, [role=button], [role=tab], [role=menuitem], [role=option], label, summary, select') || el;
  const found = targets.map((t) => {
    let els = [];
    if (!t.startsWith('text=')) try { els = [...document.querySelectorAll(t)].filter(vis); } catch {}
    if (!els.length) {
      const want = norm(t.replace(/^text=/, ''));
      const all = [...document.querySelectorAll('body *')].filter((el) => !['SCRIPT', 'STYLE'].includes(el.tagName) && vis(el));
      for (const hit of [(s) => s === want, (s) => s.includes(want)]) {
        // Only the innermost: every parent of a match holds its text too.
        const hits = all.filter((el) => said(el).some(hit));
        els = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o))).sort((a, b) => area(a) - area(b));
        if (els.length) break;
      }
      els = [...new Set(els.map(lift))];
    }
    return els;
  });
  window.__citadelShot = found.map((els) => els[0] || null);
  return found.map((els) => els.length);
}`;
const MEASURE = (scroll: boolean) => `(() => {
  const els = window.__citadelShot;
  const first = els.find(Boolean);
  const r0 = first.getBoundingClientRect();
  if (${scroll} && (r0.bottom < 0 || r0.top > innerHeight || r0.right < 0 || r0.left > innerWidth)) first.scrollIntoView({ block: 'center', inline: 'center' });
  return { w: innerWidth, h: innerHeight, rects: els.map((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }) };
})()`;

// What a Ctrl-C or a turn's timeout still undoes: the copy, and the browser with its profile folder.
const onSignal: (() => unknown)[] = [];

/** A copy of the live data at `code`'s server.ts, signed in as the person; stop() ends it and deletes the copy. */
async function boot(o: Opts): Promise<{ url: string; cookie: string; who: string; home: string; stop: () => void }> {
  const live = process.env.CITADEL_LIVE_DATA_DIR || join(homedir(), '.local/share/claude-coordinator');
  const liveDb = join(live, 'coordinator.db');
  if (!existsSync(liveDb)) throw new Error(`no live database at ${liveDb} (a turn in a container can't see it): no shot. Say so in your step, as the rule asks`);
  if (!existsSync(join(o.code, 'server.ts'))) throw new Error(`no server.ts in ${o.code} (--code, or $CITADEL_LIVE_CHECKOUT)`);
  if (!process.env.TMPDIR) throw new Error('$TMPDIR is not set: the copy goes in your own temp folder');
  const home = mkdtempSync(join(process.env.TMPDIR, 'citadel-shot-'));
  let child: ReturnType<typeof spawn> | undefined;
  const stop = () => {
    if (child?.pid && child.exitCode === null) child.kill('SIGKILL');
    // The browser, when a signal came before its page was ours to close: its --user-data-dir is in this run's folder.
    for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d)))
      try {
        if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`--user-data-dir=${home}/`)) process.kill(Number(pid), 'SIGKILL');
      } catch {}
    rmSync(home, { recursive: true, force: true });
  };
  onSignal.push(stop);
  try {
    const data = join(home, 'data');
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const db = join(data, 'coordinator.db');
    await copyDb(liveDb, db, { events: 'open' });
    scrub(db);
    const { Store } = await import('../src/db.ts');
    const store = new Store(db);
    let user;
    try {
      const ticket = Number(process.env.COORDINATOR_TICKET);
      const owner = !o.as && ticket ? store.minionOwner({ id: ticket }) : null;
      user = o.as ? (store.findUser('login', o.as) ?? store.findUser('name', o.as)) : owner != null ? store.getUser(owner) : store.listUsers().find((u) => u.admin && !u.disabled_at);
      if (!user) throw new Error(o.as ? `nobody is called ${o.as}: --as takes a login or name` : 'no one to shoot as: pass --as <login>');
    } finally {
      store.db.close();
    }
    const port = await freePort();
    const password = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const log = openSync(join(home, 'server.log'), 'a');
    const unit = join(o.code, 'tools', 'heavy-unit');
    const cmd = existsSync(unit) ? [unit, '--exec', '--what', 'citadel-shot copy', process.execPath] : [process.execPath];
    // Preview mode exits with its parent, so a killed citadel-shot takes its copy's server with it.
    child = spawn(cmd[0], [...cmd.slice(1), join(o.code, 'server.ts')], { cwd: o.code, env: { ...previewEnv(port, data, password, secret), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }, stdio: ['ignore', log, log] });
    closeSync(log);
    const url = `http://127.0.0.1:${port}/`;
    for (const end = Date.now() + BOOT_MS; ; await sleep(250)) {
      if (child.exitCode !== null) throw new Error(`the copy's server exited during boot:\n${readFileSync(join(home, 'server.log'), 'utf8').slice(-2000)}`);
      if (Date.now() > end) throw new Error(`the copy's server did not answer within ${BOOT_MS / 1000} s`);
      const ok = await fetch(`${url}api/health`, { signal: AbortSignal.timeout(2000) }).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) break;
    }
    const cookie = new Auth(password, secret).issueCookie({ id: user.id, name: user.name }, false).split(';')[0];
    return { url, cookie, who: user.login, home, stop };
  } catch (e) {
    stop();
    throw e;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '-h' || argv[0] === '--help') return console.log(USAGE);
  const o = parseArgs(argv);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.once(sig, async () => {
      // Last in, first out: the browser has exited before its folder (inside the copy's) goes.
      const undo = async () => {
        for (const f of onSignal.reverse()) await Promise.resolve(f()).catch(() => {});
      };
      await Promise.race([undo(), sleep(5000)]);
      process.exit(130);
    });
  const t0 = Date.now();
  const copy = await boot(o);
  try {
    // ui-shot's page, pointed at the copy; the cookie stays in this process.
    process.env.DEV_URL = copy.url;
    process.env.DEV_COOKIE = copy.cookie;
    // The browser's profile folder (ui-measure's launch) goes in the copy's, so whatever ends the run deletes it with the copy.
    process.env.TMPDIR = copy.home;
    const { open } = await import('./ui-shot.ts');
    mkdirSync(o.out, { recursive: true });
    const page = await open(o.route, { width: o.width, args: ['--themes', 'light', '--out', o.out] });
    onSignal.push(page.close);
    try {
      // A route Citadel has no page for opens the start page in its place (openStartScheme): a plausible, wrong picture.
      const landed = (await page.evaluate('location.hash')) as string;
      if (landed !== o.route && /^#\/(home|p\/\d+)$/.test(landed)) throw new Error(`Citadel has no page at ${o.route}: it opened ${landed} instead. Find the route in the page's own links (an href in its nav)`);
      for (const s of o.steps) await page.do(s);
      const find = async () => {
        const counts = (await page.evaluate(`(${FIND})(${JSON.stringify(o.targets)})`)) as number[];
        const missing = o.targets.filter((_, i) => !counts[i]);
        if (!missing.length) return counts;
        const file = await page.shot(`missing-${Date.now().toString(36)}`);
        throw new Error(`nothing on ${o.route} matches ${missing.map((t) => JSON.stringify(t)).join(', ')} (as ${copy.who}); the page as it was: ${file}`);
      };
      const counts = await find();
      for (const [i, n] of counts.entries()) if (n > 1) console.log(`note: ${n} things match ${JSON.stringify(o.targets[i])}; marked the first (a selector picks another)`);
      await page.evaluate(MEASURE(true));
      const file = await page.shot(`marked-${Date.now().toString(36)}`);
      // Found and measured again after the shot settled, without scrolling, so the boxes are where the picture has them: a
      // page that redrew meanwhile left the first find's elements out of it, which measure as nothing at its corner (#3251).
      await find().catch((e) => {
        rmSync(file, { force: true });
        throw e;
      });
      const { w, h, rects } = (await page.evaluate(MEASURE(false))) as { w: number; h: number; rects: Rect[] };
      const size = pngSize(readFileSync(file));
      const off = offScreen(rects, { w, h });
      if (off.length) {
        rmSync(file, { force: true });
        throw new Error(`${off.map((i) => JSON.stringify(o.targets[i])).join(', ')} ${off.length > 1 ? 'are' : 'is'} off the screen with the first target in view: shoot ${off.length > 1 ? 'them' : 'it'} on ${off.length > 1 ? 'their' : 'its'} own`);
      }
      const marks = marksFor(rects, { w, h, scale: size.w / w });
      console.log(`Shot ${o.route} at ${o.width} px as ${copy.who}, on a copy of the live data at ${o.code}'s code, in ${((Date.now() - t0) / 1000).toFixed(1)} s. Paste:\n`);
      console.log(markdownLine({ file, alt: o.alt ?? `Click ${o.targets.map((t) => t.replace(/^text=/, '')).join(', then ')}`, w: size.w, h: size.h, marks, route: o.route }));
    } finally {
      await page.close();
    }
  } finally {
    copy.stop();
  }
}

if (import.meta.main)
  await main().catch((e) => {
    console.error(`citadel-shot: ${e.message}`);
    process.exit(2);
  });
