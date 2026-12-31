// One round of the down-alert watchdog (src/watchdog.ts), run every minute by deploy/system/citadel-watchdog.service
// (or the account's own deploy/citadel-watchdog.service). `--dry-run` prints what it found and would send, and saves and sends nothing.
// Environment: DATA_DIR (Citadel's, default ~/.local/share/claude-coordinator), WATCHDOG_STATE (its
// state file, default $STATE_DIRECTORY/state.json), WATCHDOG_MINUTES (default 10; Citadel itself: 2), CITADEL_SYSTEMCTL (a stand-in systemctl, for tests),
// WATCHDOG_SYSTEM_STATE (the system timer's state file, for tests).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { loadVapidKeys, postPush, type PushMessage } from '../src/push.ts';
import { readBackups, backupProblems } from '../src/backup-freshness.ts';
import { mandateDevices } from '../src/mandate-push.ts';
import { answer, CITADEL_MINUTES, check, citadelDevices, installedAt, people, step, targets, unitState, type Person } from '../src/watchdog.ts';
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

// With the databases' drive gone (#3186) Citadel is down, and last night's backup, on the data folder's own drive, still knows who to tell.
// Immutable: a plain read-only open would leave a -wal and -shm beside the backup.
const live = join(dataDir, 'coordinator.db');
const kept = join(dataDir, 'backups');
const backup =
  existsSync(live) || !existsSync(kept)
    ? undefined
    : readdirSync(kept)
        .filter((f) => /^coordinator-\d.*\.db$/.test(f))
        .sort()
        .at(-1);
if (backup) console.log(`${live} isn't there: reading who to tell from ${backup}`);
const db = new DatabaseSync(backup ? new URL(`${pathToFileURL(join(kept, backup))}?immutable=1`) : live, { readOnly: true });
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
const inMandate = who.filter((p) => p.mandate);
const mandateRow = db.prepare("SELECT * FROM contraptions WHERE name = 'mandate'").get() as { name: string; folder: string | null; subdir?: string | null } | undefined;
const relayed = found.get('citadel')?.finding === null && found.get('app:mandate')?.finding === null;
let devices: Awaited<ReturnType<typeof mandateDevices>> = new Map();
if (mandateRow && inMandate.length) {
  let broken: string | null = null;
  try {
    devices = await mandateDevices(
      installedAt(mandateRow, home),
      home,
      inMandate.map((p) => p.id),
    );
    const unread = inMandate.flatMap((p) => ((d) => (d instanceof Error ? [`${p.name}'s: ${d.message}`] : []))(devices.get(p.id)));
    if (unread.length) broken = unread.join('; ');
    // One admin who can be reached is enough; nobody is what went unseen when the alert first shipped.
    else if (inMandate.some((p) => !p.only) && !inMandate.some((p) => !p.only && (devices.get(p.id) as unknown[]).length)) broken = 'no admin has a device with notifications on there';
  } catch (err) {
    broken = thrown(err).message ?? 'failed';
  }
  found.set('phones', { title: 'Down alerts to phones', finding: broken && `Mandate's devices can't be reached while Citadel or Mandate is down (${broken})` });
}
const { messageFor, sent, unsent } = step(prev, found, now, (key) => (key === 'citadel' ? CITADEL_MINUTES : minutes) * 60_000);
const message = messageFor(null);
const down = [...found].filter(([, f]) => f.finding).map(([, f]) => `${f.title}: ${f.finding}`);
console.log(`${found.size} watched, ${down.length ? `down: ${down.join('; ')}` : 'all up'}`);

let next = sent;
if (message) {
  // Never make a key pair here: loadVapidKeys would, and a new one orphans every subscription.
  const keyFile = join(dataDir, 'vapid.json');
  const keys = existsSync(keyFile) ? loadVapidKeys(dataDir) : null;
  // The subject the server signs with (server.ts): a push service may refuse another.
  const stored = db.prepare("SELECT value FROM settings WHERE key = 'push_subject'").get() as { value: string } | undefined;
  const subject = env.PUSH_SUBJECT ?? (stored ? JSON.parse(stored.value) : null) ?? 'https://localhost';
  const fresh = Object.entries(sent).filter(([k, e]) => e.alerted && !prev[k]?.alerted);

  /** Push `msg` to all of someone's devices in one place; whether one took it. */
  const toAll = async (p: Person, where: string, sends: (() => Promise<string | null>)[], msg: PushMessage): Promise<boolean> => {
    if (!sends.length) return false;
    console.log(`${dry ? 'Would push' : 'Pushing'} to ${p.name}${p.only ? ' (owner)' : ''} on ${sends.length} ${where} device${sends.length === 1 ? '' : 's'}: ${msg.title}: ${msg.body}`);
    if (dry) return true;
    const failed = await Promise.all(sends.map((send) => send()));
    for (const f of failed) if (f) console.error(`Push to ${p.name} failed: ${f}`);
    return failed.includes(null);
  };
  const tell = async (p: Person): Promise<'pushed' | 'left' | 'missed'> => {
    const msg = messageFor(p.only);
    if (!msg) return 'missed';
    if (p.mandate) {
      const theirs = (k: string) => !p.only || p.only.has(k);
      // What was pushed to them gets its all-clear the same way; the rest clears in Mandate.
      const back = Object.entries(unsent).some(([k, e]) => theirs(k) && e.upAt && e.pushed?.includes(p.id));
      const there = devices.get(p.id);
      // With no device on there, its item shows but nothing buzzes: their Citadel ones do, if any.
      const unheard = Array.isArray(there) && !there.length;
      if (!back && ((relayed && !unheard) || !fresh.some(([k]) => theirs(k)))) return 'left';
      if (
        Array.isArray(there) &&
        (await toAll(
          p,
          'Mandate',
          there.map((send) => () => send(msg)),
          msg,
        ))
      )
        return 'pushed';
    }
    const push = async (s: ReturnType<typeof citadelDevices>[number]): Promise<string | null> => {
      if (!keys) return `no ${keyFile} to sign with`;
      const res = await postPush(s, msg, keys, subject);
      return res.ok ? null : `answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`;
    };
    const here = citadelDevices(db, p.name).map((s) => () => push(s).catch((err) => String(thrown(err).message)));
    if (await toAll(p, 'Citadel', here, msg)) return 'pushed';
    return p.mandate && relayed ? 'left' : 'missed';
  };
  const told = await Promise.all(who.map(async (p) => ({ p, how: await tell(p) })));
  if (told.some((t) => t.how === 'left')) console.log(`Left for Citadel to put in Mandate: ${message.title}: ${message.body}`);
  // One person who got it is enough: the alert is out (Mandate rings who was missed once it can, and a phone that missed it hears the all-clear).
  if (told.every((t) => t.how === 'missed')) {
    console.log(`Nobody could be told: ${message.title}: ${message.body}`);
    next = unsent; // keep it unsaid, so the next round tries again
  } else {
    for (const [k, e] of fresh) {
      const ids = told.filter((t) => t.how === 'pushed' && (!t.p.only || t.p.only.has(k))).map((t) => t.p.id);
      if (ids.length) e.pushed = ids;
    }
  }
}
if (!dry) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(next));
  renameSync(`${stateFile}.tmp`, stateFile);
}
db.close();
