// A Windows test box Citadel makes on a lent PC (friends' PCs F10; Cara, 2026-11-29, on Plot 12's VM card: "Citadel makes
// the VM", "Make it opt in, but yeah we should allow them to do this easily if they want to add that kind of job to the
// network"). Its owner ticks it on the PC's card or at the end of the Connect wizard; Citadel makes the box's machine row
// (a VM of the PC, lending the Windows screen and CI), and the PC's agent (public/machine-testbox-agent.mjs) asks here
// each minute what the box should be: run, save (while its owner's manners or Pause hold the PC) or off (taken away). A
// SYSTEM task the lend paste's admin step installed (tools/win-test-box/box-host.ps1) makes that so on the PC.
import type { Machine, Store } from './db.ts';
import { HttpError } from './http.ts';
import { storedReport } from './machine-join.ts';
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

/** Whether its owner's manners, Pause or own use hold the PC now (owner-busy.ts): then the box is saved, freeing its memory. */
export function holds(use: OwnerUse | null): string | null {
  if (!use) return null;
  if (use.pause) return `paused ${use.pause.words}`;
  if (use.held) return use.held;
  if (use.busy && !use.busy.anyway) return use.busy.why;
  return null;
}

/** What the box should be now: off unless its owner wants one with its row made, saved while the PC is held. */
export function wantOf(setting: BoxSetting | null, hold: string | null): BoxWant {
  if (!setting?.on || setting.box === null) return 'off';
  return hold ? 'save' : 'run';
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
  return { on: s?.on ?? false, box: s?.box ?? null, cannot: s?.on ? null : boxCannot(m, status), status, kit: kitStatus(m.id) };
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
