// Citadel's disk on a lent PC (friends' PCs F3): its cap, what is used and what the runner agent is told.
// src/runner-pool.ts exports these too.
import type { Os } from './pool-place.ts';

/**
 * Citadel's disk on a lent PC (friends' PCs F3; Cara, 2026-11-29, picked "Good-guest limits"): starting values, changed only
 * here. The runner agent measures its pool folder (every slot, its tool homes, the runner copy) every 30 minutes and deletes
 * slots to these numbers, which Citadel sends it (src/machines.ts sendDisk): a slot unused `unusedDays` goes, and over the cap
 * the coldest go first, never one in use (public/runner-agent.mjs DiskBudget).
 */
export const DISK = {
  /**
   * The owner's `disk_gb` cap on the CI role when they set none (#2528; Cara, 2026-11-30: "how can we increase the default so
   * this doesnt happen in the future?"): what Citadel needs there, every pool's fullest of the last 14 days (CiLoad.poolPeak:
   * each scheme's slots at their size) times `headroom`, plus the minion worker's own cap, at least the lesser of `capGb`
   * and `share` of the drive, but never over `maxShare` of it or past leaving `minFreeGb` free.
   */
  capGb: 60,
  share: 0.15,
  headroom: 1.25,
  maxShare: 0.3,
  /** The pool starts nothing on a PC with less free than this on the drive its runner agent sits on. */
  minFreeGb: 20,
  /** A slot folder no job used for this long is deleted. */
  unusedDays: 14,
} as const;

const GB = 1e9;

/** Citadel's disk on one PC, for the gate and the CI card: what its agents measured and the cap it is held to. */
export interface DiskUse {
  /** Bytes free on the drive the runner agent sits on (Windows' when it has both); null: not measured. */
  free: number | null;
  /** Everything Citadel keeps there, in GB: each OS's pool folder and the minion worker's disk; null: nothing measured yet. */
  used_gb: number | null;
  /** The owner's disk_gb cap, or diskCap's default; null: the drive's size isn't known yet. */
  cap_gb: number | null;
  /** The owner typed cap_gb (on the CI role's "Disk, all of Citadel"); false: diskCap's default. */
  cap_own?: boolean;
  /** Slot folders its runner agents deleted in the last day for the cap, newest first (#2528). */
  cut?: { folder: string; gb: number; at: number }[];
}

/**
 * The cap Citadel's files are held to: the owner's own, else DISK's default (null: no drive size yet). `fit`: what Citadel
 * needs there (need_gb), keeps (used_gb) and the drive's free bytes; left out, the default is its floor.
 */
export function diskCap(owner: number | undefined, driveBytes: number | null, fit?: { need_gb: number; used_gb: number; free: number | null }): number | null {
  if (owner !== undefined) return owner;
  if (!driveBytes) return null;
  const floor = Math.min(DISK.capGb, Math.floor((driveBytes * DISK.share) / GB));
  if (!fit) return floor;
  const ceiling = Math.min((driveBytes * DISK.maxShare) / GB, fit.free === null ? Infinity : fit.used_gb + fit.free / GB - DISK.minFreeGb);
  // The ceilings win over the floor too: on a nearly full drive Citadel gives back slot folders until DISK.minFreeGb is free.
  return Math.max(0, Math.floor(Math.min(Math.max(floor, Math.ceil(fit.need_gb)), ceiling)));
}

/** Why the pool starts nothing on a PC for its disk, after `${name} `, or null: free space measured under DISK.minFreeGb. */
export function lowDisk(free: number | null | undefined): string | null {
  if (free == null || free >= DISK.minFreeGb * GB) return null;
  return `has only ${Math.floor(free / GB)} GB free on disk (CI starts nothing under ${DISK.minFreeGb} GB)`;
}

type DiskSample = { disk_free: number | null; disk_total: number | null; pool_bytes?: number | null; pool_cut?: { folder: string; bytes: number; at: number }[] };

/** What one PC's agents last said about disk: each OS's runner agent's newest sample, and its minion worker's own measure. */
export interface DiskSaid {
  windows: DiskSample | null;
  linux: DiskSample | null;
  worker_gb: number | null;
  /** The disk cap the worker holds itself to (src/worker-join.ts diskCapGb): it may grow to it, so the default leaves it that. */
  worker_cap_gb?: number | null;
  /** Each OS's pool folder at its fullest these 14 days (src/ci-load.ts poolPeak), in bytes; false: not read yet after a restart, so the default cap isn't known either. */
  peaks?: { windows: number | null; linux: number | null } | false;
}

/** One PC's DiskUse: the drive Windows' agent sits on when it has one (WSL's own disk reads as its virtual size), every pool folder and the worker. */
export function diskUse(said: DiskSaid, ownerCap: number | undefined): DiskUse {
  const drive = said.windows ?? said.linux;
  const parts = [said.windows?.pool_bytes, said.linux?.pool_bytes].filter((b): b is number => typeof b === 'number').map((b) => b / GB);
  if (said.worker_gb !== null) parts.push(said.worker_gb);
  const used_gb = parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) * 10) / 10 : null;
  const pools = (['windows', 'linux'] as const).map((os) => Math.max(said[os]?.pool_bytes ?? 0, (said.peaks && said.peaks[os]) || 0) / GB).reduce((a, b) => a + b, 0);
  const need_gb = pools * DISK.headroom + Math.max(said.worker_gb ?? 0, said.worker_cap_gb ?? 0);
  const free = drive?.disk_free ?? null;
  const cut = [said.windows, said.linux].flatMap((s) => s?.pool_cut ?? []).map((c) => ({ folder: c.folder, gb: Math.round(c.bytes / 1e8) / 10, at: c.at }));
  return {
    free,
    used_gb,
    cap_gb: diskCap(ownerCap, said.peaks === false ? null : (drive?.disk_total ?? null), need_gb > 0 ? { need_gb, used_gb: used_gb ?? 0, free } : undefined),
    cap_own: ownerCap !== undefined,
    cut: cut.sort((a, b) => b.at - a.at),
  };
}

/** What Citadel tells one OS's runner agent (public/runner-agent.mjs DiskBudget): the cap, the GB everything else of Citadel's there holds, and the unused age. */
export function diskBudget(said: DiskSaid, ownerCap: number | undefined, os: Os): { cap_gb: number | null; other_gb: number; unused_days: number } {
  const use = diskUse(said, ownerCap);
  const own = (said[os]?.pool_bytes ?? 0) / GB;
  return { cap_gb: use.cap_gb, other_gb: Math.max(0, Math.round(((use.used_gb ?? 0) - own) * 10) / 10), unused_days: DISK.unusedDays };
}
