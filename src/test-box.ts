// A Windows test box Citadel makes on a lent PC (friends' PCs F10; Cara, 2026-11-29, on Plot 12's VM card: "Citadel makes
// the VM", "Make it opt in, but yeah we should allow them to do this easily if they want to add that kind of job to the
// network"). Its owner ticks it on the PC's card or at the end of the Connect wizard; Citadel makes the box's machine row
// (a VM of the PC, lending the Windows screen and CI), and the PC's agent (public/machine-testbox-agent.mjs) asks here
// each minute what the box should be: run, save (while short memory, its owner's manners or Pause hold the PC, once nothing runs in
// the box: TestBoxes) or off (taken away). A
// SYSTEM task the lend paste's admin step installed (tools/win-test-box/box-host.ps1) makes that so on the PC.
import type { Machine, Store } from './db.ts';
import { HttpError } from './http.ts';
import { storedReport } from './machine-join.ts';
import type { RoleRow } from './machine-roles.ts';
import type { OwnerUse } from './owner-busy.ts';

/** What the PC's SYSTEM task says the box is (box-host.ps1 Write-Status); no-task: this PC's paste is from before F10. */
export const BOX_STATES = ['no-task', 'none', 'cannot', 'needs-iso', 'needs-restart', 'building', 'joining', 'running', 'saved', 'removing', 'failed'] as const;
export type BoxState = (typeof BOX_STATES)[number];
export type BoxStatus = { state: BoxState; text: string; at: number };
export type BoxWant = 'run' | 'save' | 'off';

/** Kept per PC: whether its owner wants a box, and the box's machine row once made. */
export type BoxSetting = { on: boolean; box: number | null; by: string; at: number };
export const boxKey = (host: number) => `test_box:${host}`;

/** What its agent last said about each PC's box, in memory: the agent says it again within a minute of a restart. */
const statuses = new Map<number, BoxStatus>();
export const boxStatus = (host: number): BoxStatus | null => statuses.get(host) ?? null;
export const setBoxStatus = (host: number, status: BoxStatus) => void statuses.set(host, status);

/** Where the kit's own update stands on the PC (box-host.ps1 Write-KitStatus, #2584): its version, the last one the whole
 * kit matched ('' before any), and why a waiting or failed one waits. Null: a kit from before it updated itself. */
export type KitStatus = { version: string; state: 'current' | 'waiting' | 'failed'; why: string; at: number };
const kits = new Map<number, KitStatus>();
export const kitStatus = (host: number): KitStatus | null => kits.get(host) ?? null;
/** Keeps the agent's word on the kit; true when it changed what its card shows. */
export function setKitStatus(host: number, kit: KitStatus | null): boolean {
  const was = kits.get(host) ?? null;
  if (kit) kits.set(host, kit);
  else kits.delete(host);
  return was?.version !== kit?.version || was?.state !== kit?.state || was?.why !== kit?.why;
}

/** The agent's word on the kit, or null when it sent none or a bad one: a bad kit line never costs the box its ask. */
export function cleanKit(v: unknown, now = Date.now()): KitStatus | null {
  const k = (v ?? null) as Record<string, unknown> | null;
  if (!k || typeof k !== 'object') return null;
  const state = (['current', 'waiting', 'failed'] as const).find((x) => x === k.state);
  if (!state || typeof k.version !== 'string' || !/^([0-9a-f]{12})?$/.test(k.version)) return null;
  const why =
    typeof k.why === 'string'
      ? k.why
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .trim()
          .slice(0, 300)
      : '';
  return { version: k.version, state, why, at: now };
}

/** The agent's word on the box, kept only when it is one: a known state and a short line of plain text. */
export function cleanStatus(v: unknown, now = Date.now()): BoxStatus {
  const s = (v ?? {}) as Record<string, unknown>;
  const state = BOX_STATES.find((x) => x === s.state);
  if (!state) throw new HttpError(400, `status.state must be one of ${BOX_STATES.join(', ')}`);
  const text =
    typeof s.text === 'string'
      ? s.text
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .trim()
          .slice(0, 300)
      : '';
  return { state, text, at: now };
}

/**
 * Why this PC can't make a box, in words for its card, or null when it can (or might: its agent hasn't said). A VM can't
 * hold one; Hyper-V needs Windows Pro, Enterprise or Education; an agent from before F10 says no edition.
 */
export function boxCannot(m: Pick<Machine, 'vm_of' | 'report'>, status: BoxStatus | null): string | null {
  if (m.vm_of != null) return 'A test box runs on a PC, not inside another VM';
  const r = storedReport(m);
  if (!r) return null;
  if (r.os !== 'windows') return 'A Windows test box needs a Windows PC';
  if (/\bHome\b/.test(r.os_name)) return `${r.os_name} has no Hyper-V: a test box needs Windows Pro, Enterprise or Education`;
  if (status?.state === 'cannot') return status.text || "This PC can't run Hyper-V";
  if (!/\b(Pro|Enterprise|Education)\b/.test(r.os_name)) return 'Update this PC (on its card) so Citadel can tell its Windows edition';
  return null;
}

/**
 * Whether its owner's manners, Pause or short memory hold the PC now (owner-busy.ts): then the box is saved, freeing its
 * memory. A game, a full-screen app or their own CPU use doesn't (Cara, 2026-12-30, #3162's card: "Leave it on").
 */
export function holds(use: OwnerUse | null): string | null {
  if (!use) return null;
  if (use.pause) return `paused ${use.pause.words}`;
  if (use.held) return use.held;
  if (use.busy?.memory && !use.busy.anyway) return use.busy.why;
  return null;
}

/** What the box should be now: off unless its owner wants one with its row made, saved while the PC is held. */
export function wantOf(setting: BoxSetting | null, hold: string | null): BoxWant {
  if (!setting?.on || setting.box === null) return 'off';
  return hold ? 'save' : 'run';
}

/** Why each PC's box is held, kept so a restart, which forgets a busy spell, doesn't start the box and stop it again (#3162). */
export type BoxHold = {
  why: string;
  /** Its owner's Pause, which is kept itself: gone means resumed. */
  pause: boolean;
  /** The `since` of a busy spell that ran short of memory: the hold lasts that whole spell, as the box going is what freed the memory. */
  low?: number | null;
  /** When the box was let go; null while it is held. */
  until: number | null;
};
export const holdKey = (host: number) => `test_box_hold:${host}`;
/** How long after a start of Citadel's a kept hold stands, for the busy watch to see the PC again, and a running box isn't newly shut down, for its jobs to be read. */
export const BOX_SETTLE_MS = 5 * 60_000;

export interface TestBoxDeps {
  store: Pick<Store, 'getSetting' | 'setSetting' | 'getMachine'>;
  now(): number;
  /** When this server started. */
  startedAt(): number;
  /** The PC's owner's use, or null when nothing reads it. */
  use(host: number): OwnerUse | null;
  /** Whether a CI job, a screen turn, a set-up run or any job of Citadel's runs in the box, or starts there. */
  inUse(box: number): boolean;
  log?(line: string): void;
}

/** Whether a box is in use: Citadel's work on the machine, a turn at its screen or booked to be, or a Set up or Test not done. */
export const boxInUse = (f: { runs: boolean; atScreen: number; screenHeld: boolean; roles: readonly Pick<RoleRow, 'setup'>[] }) => f.runs || f.atScreen > 0 || f.screenHeld || f.roles.some((r) => (r.setup?.run as { done?: number | null } | undefined)?.done === null);

/** Each PC's box's hold, and what its agent is told: a held box takes nothing new at once, and goes once it is idle. */
export class TestBoxes {
  private d: TestBoxDeps;
  /** What each box was last told, for the log. */
  private told = new Map<number, string>();
  constructor(d: TestBoxDeps) {
    this.d = d;
  }

  private settling = () => this.d.now() - this.d.startedAt() < BOX_SETTLE_MS;

  /** Whether the PC's busy spell is the one a kept hold saw run short of memory. A restart forgets it, so one begun as the watch starts again is taken for it. */
  private ranShort(kept: BoxHold | null, busy: OwnerUse['busy'] | undefined): boolean {
    if (!busy || kept?.low == null || kept.until !== null) return false;
    const at = this.d.startedAt();
    return busy.since === kept.low || (kept.low < at && busy.since >= at && busy.since < at + BOX_SETTLE_MS);
  }

  /** Why the PC holds its box now, or null. */
  hold(host: number): string | null {
    const use = this.d.use(host);
    const live = holds(use);
    if (live || use?.busy?.anyway) return live;
    const kept = this.d.store.getSetting<BoxHold>(holdKey(host));
    if (use?.busy && this.ranShort(kept, use.busy)) return `the PC ran short on memory, and ${use.busy.why}`;
    return kept && kept.until === null && !kept.pause && this.settling() ? kept.why : null;
  }

  /** Why Citadel holds this machine, after "is ": "paused: Cara is in a game"; null for one that is no box of Citadel's. */
  boxHold(machine: number): string | null {
    const host = this.d.store.getMachine(machine)?.vm_of;
    if (host == null) return null;
    const s = this.d.store.getSetting<BoxSetting>(boxKey(host));
    const why = s?.on && s.box === machine ? this.hold(host) : null;
    return why && (why.startsWith('paused') ? why : `paused: ${why}`);
  }

  /** When the PC last held its box: now while it does, null if never. */
  heldAt(host: number): number | null {
    return this.hold(host) ? this.d.now() : (this.d.store.getSetting<BoxHold>(holdKey(host))?.until ?? null);
  }

  /** What the box should be, for its agent's ask; keeps the hold and logs each change with its reason. */
  want(host: number, s: BoxSetting | null, state: BoxState): BoxWant {
    const why = this.hold(host);
    const use = this.d.use(host);
    const want = wantOf(s, why);
    if (want === 'off') return (this.tell(host, s, 'off', 'off'), want);
    const was = this.d.store.getSetting<BoxHold>(holdKey(host));
    // A figure in it moves every minute ("2.1 GB of memory free"): only other words are news.
    const words = (w: string) => w.replace(/[\d.]+(?=%| ?GB)/g, '#');
    // Kept whatever else holds the PC too: a Pause or the battery ending mid-spell must not start the box into short memory.
    const low = use?.busy ? (use.busy.memory || this.ranShort(was, use.busy) ? use.busy.since : null) : was?.until === null && this.settling() ? (was.low ?? null) : null;
    if (why && (was?.until !== null || words(was.why) !== words(why) || (was.low ?? null) !== low)) this.d.store.setSetting(holdKey(host), { why, pause: !!use?.pause, low, until: null } satisfies BoxHold);
    if (!why && was?.until === null) this.d.store.setSetting(holdKey(host), { ...was, until: this.d.now() } satisfies BoxHold);
    if (!why) return (this.tell(host, s, 'run', was?.until === null ? `run (let go: ${was.why})` : 'run'), want);
    // Only a box that is up has anything to finish: work the books still show in a box already down doesn't start it.
    if (state === 'running' && (this.settling() || this.d.inUse(s!.box!))) return (this.tell(host, s, 'wait', `stays up until what runs in it ends, then shuts down (${why})`), 'run');
    return (this.tell(host, s, 'save', `shut down (${why})`), want);
  }

  private tell(host: number, s: BoxSetting | null, word: string, line: string) {
    const was = this.told.get(host);
    this.told.set(host, word);
    if (was === word || (was === undefined && word === 'off')) return;
    (this.d.log ?? console.log)(`Test box ${this.d.store.getMachine(s?.box ?? -1)?.name ?? `of machine ${host}`}: ${line}`);
  }
}

/** The box's machine name: the PC's with -box, in the Machines page's 30 characters, the next free one if taken. */
export function boxName(host: string, taken: (name: string) => boolean): string {
  const base = `${host.slice(0, 26).replace(/-+$/, '')}-box`;
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const name = `${base.slice(0, 30 - String(n).length - 1).replace(/-+$/, '')}-${n}`;
    if (!taken(name)) return name;
  }
}

/** The PC's box as its card shows it: wanted or not, why it can't, what the PC last said, and the box's row. */
export function boxView(store: Pick<Store, 'getSetting'>, m: Machine) {
  const r = storedReport(m);
  if (m.vm_of != null || (r && r.os !== 'windows')) return null;
  const s = store.getSetting<BoxSetting>(boxKey(m.id));
  const status = boxStatus(m.id);
  const kept = store.getSetting<BoxHold>(holdKey(m.id));
  return { on: s?.on ?? false, box: s?.box ?? null, cannot: s?.on ? null : boxCannot(m, status), status, kit: kitStatus(m.id), hold: s?.on && kept?.until === null ? kept.why : null };
}

/** The PC's box's row, or undefined once it's gone: ids are reused, so a row that isn't this PC's VM is someone else's machine. */
export function boxRow(store: Pick<Store, 'getMachine'>, host: Pick<Machine, 'id'>, s: BoxSetting | null): Machine | undefined {
  const box = s?.box != null ? store.getMachine(s.box) : undefined;
  return box?.vm_of === host.id ? box : undefined;
}

/** A PC leaving Citadel: its box's setting goes, and its box's row is returned for dropping with it (routes/machines.ts dropMachine). */
export function forgetBox(store: Pick<Store, 'getSetting' | 'deleteSetting' | 'getMachine'>, host: Machine): Machine | undefined {
  statuses.delete(host.id); // ids are reused: a new PC hears nothing of this one's box
  kits.delete(host.id);
  store.deleteSetting(holdKey(host.id));
  const s = store.getSetting<BoxSetting>(boxKey(host.id));
  if (!s) return undefined;
  store.deleteSetting(boxKey(host.id));
  return boxRow(store, host, s);
}

/**
 * What a PC leaving Citadel keeps of its test box, as the admin PowerShell that takes it off (Plot 12 ship review): the
 * SYSTEM tasks (the box's, and its hourly GPU look, #2581) and kit the lend paste's admin step installs on every Pro,
 * Enterprise or Education PC, and the box's VM and disk if one was made. Removing the row reaches nothing there (its
 * agent's token goes with it), so the Machines page shows this to its owner. It runs the kit's own box-host.ps1 with an
 * off want, which removes only the VM box.json says it made (a half-built one's disk too), then the kit, only once that
 * says none. The tasks go before that run, so neither holds its mutex, and again after it: every run registers a missing
 * one (Register-KitTasks), and with the kit gone they would fail for ever. Null for a PC that can't have them: a VM, not Windows, Home, or one whose agent says no task.
 */
export function boxLeftovers(host: Machine): string | null {
  const r = storedReport(host);
  if (host.vm_of != null || !r || r.os !== 'windows' || /\bHome\b/.test(r.os_name) || boxStatus(host.id)?.state === 'no-task') return null;
  const dropTasks = [`Stop-ScheduledTask -TaskName 'Citadel test box'`, `Unregister-ScheduledTask -TaskName 'Citadel test box' -Confirm:$false`, `Stop-ScheduledTask -TaskName 'Citadel test box GPU'`, `Unregister-ScheduledTask -TaskName 'Citadel test box GPU' -Confirm:$false`];
  return [
    `$kit = "$env:ProgramFiles\\Citadel\\test-box"`,
    `$ErrorActionPreference = 'SilentlyContinue'`,
    ...dropTasks,
    `if (Test-Path "$kit\\box-host.ps1") {`,
    `  $off = "$env:TEMP\\citadel-test-box-off"`,
    `  New-Item -ItemType Directory -Force $off | Out-Null`,
    `  '{"want":"off"}' | Set-Content "$off\\test-box-want.json"`,
    `  $f = "$kit\\box-host.ps1"`,
    `  powershell.exe -ExecutionPolicy Bypass -File $f -AgentDir $off`,
    `  $s = Get-Content "$kit\\status\\test-box-status.json" -Raw`,
    `  $state = ($s | ConvertFrom-Json).state`,
    `  if ($state -in 'none', 'cannot') {`,
    ...dropTasks.map((l) => `    ${l}`),
    `    Remove-Item -Recurse -Force $kit, $off`,
    `  } else { "The box is still there: $kit\\box-host.log says why." }`,
    `}`,
    `$ErrorActionPreference = 'Continue'`,
  ].join('\n');
}
