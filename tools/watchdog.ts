// One round of the down-alert watchdog (src/watchdog.ts), run every minute by deploy/system/citadel-watchdog.service
// (or the account's own deploy/citadel-watchdog.service). `--dry-run` prints what it found and would send, and saves and sends nothing.
// Environment: DATA_DIR (Citadel's, default ~/.local/share/claude-coordinator), WATCHDOG_STATE (its
// state file, default $STATE_DIRECTORY/state.json), WATCHDOG_MINUTES (default 10; Citadel itself: 2), CITADEL_SYSTEMCTL (a stand-in systemctl, for tests),
// WATCHDOG_SYSTEM_STATE (the system timer's state file, for tests).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadVapidKeys, postPush } from '../src/push.ts';
import { readBackups, backupProblems } from '../src/backup-freshness.ts';
import { mandateDevices } from '../src/mandate-push.ts';
import { answer, CITADEL_MINUTES, check, installedAt, people, recipients, step, targets, unitState } from '../src/watchdog.ts';
import { STALE_MS, SYSTEM_STATE, type WatchState } from '../src/watchdog-state.ts';
import { thrown } from '../src/thrown.ts';

const env = process.env;
const dry = process.argv.includes('--dry-run');
const home = homedir();
const dataDir = env.DATA_DIR || join(home, '.local/share/claude-coordinator');
const stateFile = env.WATCHDOG_STATE || join(env.STATE_DIRECTORY || join(home, '.local/state/citadel-watchdog'), 'state.json');
const minutes = Number(env.WATCHDOG_MINUTES) || 10;
const systemctl = env.CITADEL_SYSTEMCTL || 'systemctl';
const wants = join(home, '.config/systemd/user/default.target.wants');

// Only one of the two timers pushes (#3098): the account's own steps aside while the system one's rounds are fresh, and
// picks up again if they stop. The system one's state goes stale only when it isn't running: every round rewrites it.
const systemState = env.WATCHDOG_SYSTEM_STATE || SYSTEM_STATE;
if (!dry && env.STATE_DIRECTORY && stateFile !== systemState && Date.now() - (statSync(systemState, { throwIfNoEntry: false })?.mtimeMs ?? 0) < STALE_MS) {
  rmSync(stateFile, { force: true }); // what it saw before is old news by the time it picks up again
  console.log('The system watchdog is running: nothing to do here.');
  process.exit(0);
}

const db = new DatabaseSync(join(dataDir, 'coordinator.db'), { readOnly: true });
let prev: WatchState = {};
try {
  prev = JSON.parse(readFileSync(stateFile, 'utf8'));
  // Rounds stopped for a while (the box was off): one not said yet starts its clock again, or a first round before Citadel is up would push at once.
  if (Date.now() - statSync(stateFile).mtimeMs > STALE_MS) prev = Object.fromEntries(Object.entries(prev).filter(([, e]) => e.alerted));
} catch (err) {
  if (thrown(err).code !== 'ENOENT') console.error(`Starting afresh: ${stateFile} unreadable (${thrown(err).message})`);
}

const now = Date.now();
// WATCHDOG_CITADEL_PORT: tests point it at a stand-in, never the live port.
const found = await check(targets(db, home, Number(env.WATCHDOG_CITADEL_PORT) || undefined), { unitState: (u) => unitState(u, systemctl, wants), answer });
// A missed or failed night is one more finding (admins only: its key isn't an app's), pushed like a down alert once it has lasted the threshold, #1142.
const appRows = db.prepare('SELECT name, title FROM contraptions ORDER BY name').all() as { name: string; title: string }[];
const missing = backupProblems(await readBackups(dataDir, home, appRows, now), now);
found.set('backup', { title: 'Nightly backup', finding: missing.length ? missing.join('; ') : null });
// People hear through Mandate (#3098). With it and Citadel up, the live server puts what this round calls down in Mandate
// (src/down-alerts.ts); with either down, this pushes to Mandate's devices itself. That way is loaded every round, so one
// that broke is a finding while Mandate can still say so.
const who = people(db);
const mandateRow = db.prepare("SELECT * FROM contraptions WHERE name = 'mandate'").get() as { name: string; folder: string | null; subdir?: string | null } | undefined;
const relayed = found.get('citadel')?.finding === null && found.get('app:mandate')?.finding === null;
let devices: Awaited<ReturnType<typeof mandateDevices>> = new Map();
if (mandateRow && who.length) {
  let broken: string | null = null;
  try {
    devices = await mandateDevices(
      installedAt(mandateRow, home),
      home,
      who.map((p) => p.id),
    );
    const none = who.filter((p) => !p.only && !devices.get(p.id)?.length).map((p) => p.name);
    if (none.length) broken = `no device has notifications on in Mandate for ${none.join(', ')}, so nothing can reach them while Citadel or Mandate is down`;
  } catch (err) {
    broken = `Mandate's devices can't be read (${thrown(err).message}), so nothing can reach phones while Citadel or Mandate is down`;
  }
  found.set('phones', { title: 'Down alerts to phones', finding: broken });
}
const { messageFor, sent, unsent } = step(prev, found, now, (key) => (key === 'citadel' ? CITADEL_MINUTES : minutes) * 60_000);
const message = messageFor(null);
const down = [...found].filter(([, f]) => f.finding).map(([, f]) => `${f.title}: ${f.finding}`);
console.log(`${found.size} watched, ${down.length ? `down: ${down.join('; ')}` : 'all up'}`);

let next = sent;
if (message) {
  const { title, body } = message;
  // What was pushed while Mandate couldn't show it gets its all-clear the same way; the rest clears in Mandate.
  const direct = !relayed || Object.values(unsent).some((e) => e.upAt && e.pushed);
  const sends: { name: string; send: () => Promise<string | null> }[] = [];
  const say = (name: string, to: string, msg: { title: string; body: string }) => console.log(`${dry ? 'Would push' : 'Pushing'} to ${name}${to}: ${msg.title}: ${msg.body}`);
  if (direct) {
    for (const p of who) {
      const msg = messageFor(p.only);
      const theirs = devices.get(p.id) ?? [];
      if (!msg || !theirs.length) continue;
      say(p.name, `${p.only ? ' (owner)' : ''} on ${theirs.length} Mandate device${theirs.length === 1 ? '' : 's'}`, msg);
      for (const send of theirs) sends.push({ name: p.name, send: () => send({ title: msg.title, body: msg.body, tag: msg.tag }) });
    }
  } else if (who.length) console.log(`${dry ? 'Would leave' : 'Left'} for Citadel to put in Mandate: ${title}: ${body}`);
  const subs = recipients(db);
  // Never make a key pair here: loadVapidKeys would, and a new one orphans every subscription.
  const keyFile = join(dataDir, 'vapid.json');
  if (subs.length && !existsSync(keyFile)) console.error(`No ${keyFile}: nothing to sign pushes with.`);
  else if (subs.length) {
    const keys = loadVapidKeys(dataDir);
    // The subject the server signs with (server.ts): a push service may refuse another.
    const stored = db.prepare("SELECT value FROM settings WHERE key = 'push_subject'").get() as { value: string } | undefined;
    const subject = env.PUSH_SUBJECT ?? (stored ? JSON.parse(stored.value) : null) ?? 'https://localhost';
    for (const s of subs) {
      say(s.name, '', message);
      sends.push({
        name: s.name,
        send: () =>
          postPush(s, message, keys, subject).then(
            async (res) => (res.ok ? null : `answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`),
            (err) => err.message,
          ),
      });
    }
  }
  const left = !direct && who.length > 0;
  if (!sends.length && !left) console.log(`No device to push to: ${title}: ${body}`);
  const results = dry ? [] : await Promise.all(sends.map(async (s) => ({ name: s.name, failed: await s.send() })));
  for (const r of results) if (r.failed) console.error(`Push to ${r.name} failed: ${r.failed}`);
  // One device that got it is enough: the alert is out (a phone that missed it hears the all-clear).
  const delivered = dry || left || results.some((r) => !r.failed);
  // Undelivered: keep it unsaid, so the next round tries again.
  if (!delivered) next = unsent;
  else if (direct) for (const [k, e] of Object.entries(sent)) if (e.alerted && !prev[k]?.alerted) e.pushed = true;
}
if (!dry) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(next));
  renameSync(`${stateFile}.tmp`, stateFile);
}
db.close();
