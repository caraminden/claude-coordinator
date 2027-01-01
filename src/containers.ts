// Rootless podman containers that Citadel's server drives by name: each person's Claude container
// (src/claude-link.ts, #213), and later Citadel apps. Only the server calls this; the tripwire keeps
// turns away from `citadel-claude-*` containers, their volumes and podman's storage.
//
// A container runs `sleep infinity` under catatonit (--init) in a transient systemd user unit of its
// own name, so it stays up without a unit file to install, and work goes in with `podman exec`.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { thpProps } from './unit-thp.ts';
import { execFile } from './program-thread.ts';

export interface Mount {
  /** A host path, or with `volume` a named volume. */
  src: string;
  dst: string;
  ro?: boolean;
  volume?: boolean;
}

export interface ContainerSpec {
  name: string;
  image: string;
  mounts: Mount[];
  env?: Record<string, string>;
  /**
   * Memory limits, set on the container's systemd unit (src/containers.ts start), e.g. { high: '12G', max: '14G', swap: '4G' }:
   * high throttles and reclaims, max OOM-kills inside the unit, swap bounds zram, whose pages cost RAM the cgroup isn't
   * charged for. Not podman's --memory or --cpus: systemd-run gives podman no delegated controllers, so --cgroups=split's payload
   * cgroup has none and neither ever applied (#1214: a container started with --memory 6g peaked at 22.3G). No CPU cap, as before.
   */
  memory?: { high: string; max: string; swap: string };
  /** The systemd slice its unit runs in; unset, Containers' own (citadel.slice). Part of the spec, so a change restarts it. */
  slice?: string;
  /** Unit properties besides the memory limits, e.g. oomd passing it over. */
  props?: string[];
  /**
   * Whether a named volume is chowned as it mounts (podman's :U walks every file and fails if one goes meanwhile). False where the
   * volume is already the person's and their other container may be writing in it (#1882).
   */
  chown?: boolean;
}

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs a command to completion; swapped for a fake in tests. */
export type RunCmd = (cmd: string, args: string[], opts?: { timeout?: number }) => Promise<CmdResult>;

export const runCmd: RunCmd = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout ?? 60_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || err?.message || '') });
    });
  });

/** The label that records which spec a container was started from, so a changed spec restarts it. */
const SPEC_LABEL = 'citadel.spec';

/**
 * The payload cgroup's ceiling on tasks (processes and threads), shared by every turn the person runs at once. Podman's
 * default of 2048 refused 504 forks on 2026-11-24 and five claudes aborted (#1848). It holds only until systemd takes the
 * payload's controllers back (seen later in a container's life: no pids.max, 3083 threads); from then on only the unit's
 * TasksMax (35743 on perigee) does. Just under that, so either way about the same ceiling applies.
 */
const PIDS_LIMIT = 32_768;

/** A short hash of what a container is made of: image, mounts, env, limits and slice (one with no slice of its own keeps its hash). */
export function specHash(spec: ContainerSpec): string {
  return createHash('sha256')
    .update(JSON.stringify([spec.image, spec.mounts, spec.env ?? {}, spec.memory ?? null, PIDS_LIMIT, ...(spec.slice ? [spec.slice, spec.props ?? []] : [])]))
    .digest('hex')
    .slice(0, 12);
}

/** systemd-run's -p properties for a spec's unit: its memory limits (ContainerSpec.memory). */
export function unitProps(spec: ContainerSpec): string[] {
  const m = spec.memory;
  return m ? ['-p', `MemoryHigh=${m.high}`, '-p', `MemoryMax=${m.max}`, '-p', `MemorySwapMax=${m.swap}`] : [];
}

/** A systemd size as bytes: `12G`, the plain bytes `systemctl show` prints, or `infinity`. NaN for anything else (`[not set]`). */
function sizeBytes(v: string): number {
  if (v === 'infinity') return Infinity;
  const m = v.match(/^(\d+)([KMGT]?)$/);
  return m ? Number(m[1]) * 1024 ** ' KMGT'.indexOf(m[2] || ' ') : NaN;
}

/** What raiseLimits did with one running container. */
export interface LimitChange {
  name: string;
  /** `waits`: a limit would go down, which under running work is a reclaim storm, so it stays until its idle restart. */
  did: 'raised' | 'waits' | 'failed';
  from: string;
  to: string;
  error?: string;
}

/** podman run's arguments for a spec, after `run`. */
export function runArgs(spec: ContainerSpec): string[] {
  const args = ['--rm', '--replace', '--name', spec.name, '--init', '--userns=keep-id', '--network=host', '--cgroups=split', `--pids-limit=${PIDS_LIMIT}`, '--label', `${SPEC_LABEL}=${specHash(spec)}`];
  for (const [k, v] of Object.entries(spec.env ?? {})) args.push('-e', `${k}=${v}`);
  for (const m of spec.mounts) {
    // A named volume is chowned to the user (:U), so keep-id's user owns its own home.
    args.push(m.volume ? '-v' : '--mount', m.volume ? `${m.src}:${m.dst}${[...(spec.chown === false ? [] : ['U']), ...(m.ro ? ['ro'] : [])].map((o, i) => (i ? ',' : ':') + o).join('')}` : `type=bind,src=${m.src},dst=${m.dst}${m.ro ? ',ro' : ''}`);
  }
  args.push(spec.image, 'sleep', 'infinity');
  return args;
}

export class Containers {
  private run: RunCmd;
  private slice: string;

  constructor(run: RunCmd = runCmd, slice = 'citadel.slice') {
    this.run = run;
    this.slice = slice;
  }

  /** Whether podman works here at all (a box without it can't link anyone). */
  async available(): Promise<boolean> {
    return (await this.run('podman', ['--version'])).code === 0;
  }

  /** Running, paused (by hand; its processes are frozen, not gone), stopped (exists but not running) or missing; with the spec hash it was started from. */
  async status(name: string): Promise<{ state: 'running' | 'paused' | 'stopped' | 'missing'; spec: string | null }> {
    const r = await this.run('podman', ['container', 'inspect', '--format', `{{if .State.Paused}}paused{{else}}{{.State.Running}}{{end}} {{index .Config.Labels "${SPEC_LABEL}"}}`, name]);
    if (r.code !== 0) return { state: 'missing', spec: null };
    const [running, spec] = r.stdout.trim().split(' ');
    return { state: running === 'true' ? 'running' : running === 'paused' ? 'paused' : 'stopped', spec: spec && spec !== '<no' ? spec : null };
  }

  /**
   * Start the container from `spec` in a transient user unit of the same name, and wait until it
   * runs. A container already running from the same spec is left alone; one from another spec is
   * replaced, so only call this with a different spec when nothing runs in it.
   */
  async start(spec: ContainerSpec, timeoutMs = 60_000): Promise<void> {
    const now = await this.status(spec.name);
    if (now.state === 'running' && now.spec === specHash(spec)) return;
    if (now.state !== 'missing') await this.stop(spec.name);
    // Many of the person's turns run in this one container, so an OOM kill must take only the process the
    // kernel picked: systemd's default OOMPolicy=stop would stop the unit and every turn with it. The memory limits sit
    // on this unit, whose cgroup holds conmon and the payload, so going past them OOM-kills inside the container only.
    const unit = await this.run('systemd-run', ['--user', '--collect', '--quiet', `--unit=${spec.name}`, `--slice=${spec.slice ?? this.slice}`, '-p', 'TimeoutStopSec=20', '-p', 'OOMPolicy=continue', ...(spec.props ?? []).flatMap((p) => ['-p', p]), ...thpProps(), ...unitProps(spec), 'podman', 'run', ...runArgs(spec)]);
    if (unit.code !== 0) throw new Error(`could not start ${spec.name}: ${unit.stderr.trim() || `systemd-run exited ${unit.code}`}`);
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if ((await this.status(spec.name)).state === 'running') return;
      // Its unit ended (podman refused): say why now rather than at the timeout.
      if ((await this.run('systemctl', ['--user', 'is-active', spec.name])).stdout.trim() === 'inactive') break;
      await sleep(300);
    }
    // podman's own error line, not the whole command systemd-run logs before it.
    const log = (await this.run('journalctl', ['--user', '-u', spec.name, '-n', '20', '--no-pager', '-o', 'cat'])).stdout.split('\n');
    const why =
      log.find((l) => /^Error: /.test(l.trim()))?.trim() ??
      log
        .filter((l) => l.trim() && !/^Started /.test(l))
        .at(-1)
        ?.trim();
    throw new Error(`${spec.name} didn't start${why ? `: ${why.slice(0, 300)}` : ''}`);
  }

  /**
   * Raise the memory limits of containers already running to what's asked (#2004): the unit's cgroup holds conmon and the payload,
   * so no process in it stops or restarts. Only up, and all three together: one that would go down leaves them all (LimitChange `waits`).
   * The container keeps the spec label it started with, so it still restarts at its next idle moment. Returns what changed or
   * couldn't, nothing for a container not running or already right.
   */
  async raiseLimits(want: { name: string; memory: { high: string; max: string; swap: string } }[]): Promise<LimitChange[]> {
    if (!want.length) return [];
    const r = await this.run('systemctl', ['--user', 'show', '-p', 'Id', '-p', 'ActiveState', '-p', 'MemoryHigh', '-p', 'MemoryMax', '-p', 'MemorySwapMax', ...want.map((w) => `${w.name}.service`)]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `systemctl show exited ${r.code}`);
    // One block of key=value lines for each unit, in any order.
    const shown = new Map(
      r.stdout.split(/\n\n+/).map((block) => {
        const props = Object.fromEntries(block.split('\n').map((l): [string, string] => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
        return [props.Id ?? '', props] as const;
      }),
    );
    const done: LimitChange[] = [];
    for (const w of want) {
      const now = shown.get(`${w.name}.service`);
      if (now?.ActiveState !== 'active') continue;
      const keys = [
        ['MemoryHigh', w.memory.high],
        ['MemoryMax', w.memory.max],
        ['MemorySwapMax', w.memory.swap],
      ] as const;
      const pairs = keys.map(([k, to]) => ({ is: sizeBytes(now[k] ?? ''), to: sizeBytes(to) }));
      if (pairs.every((p) => p.is === p.to)) continue;
      const change = { name: w.name, from: keys.map(([k]) => `${k}=${now[k]}`).join(' '), to: keys.map(([k, to]) => `${k}=${to}`).join(' ') };
      // A size it can't read counts as lower: never change what can't be compared.
      if (!pairs.every((p) => p.is <= p.to)) {
        done.push({ ...change, did: 'waits' });
        continue;
      }
      const set = await this.run('systemctl', ['--user', 'set-property', '--runtime', `${w.name}.service`, ...keys.map(([k, to]) => `${k}=${to}`)]);
      done.push(set.code === 0 ? { ...change, did: 'raised' } : { ...change, did: 'failed', error: set.stderr.trim() || `systemctl exited ${set.code}` });
    }
    return done;
  }

  /** Stop and remove the container (its unit ends with it). */
  async stop(name: string): Promise<void> {
    await this.run('podman', ['stop', '-t', '10', name], { timeout: 30_000 });
    await this.run('podman', ['rm', '-f', '-t', '0', name]);
    await this.run('systemctl', ['--user', 'stop', name]);
  }

  /** Run a command in the container and wait for it. */
  exec(name: string, args: string[], opts: { timeout?: number; env?: Record<string, string> } = {}): Promise<CmdResult> {
    return this.run('podman', ['exec', ...envArgs(opts.env), name, ...args], { timeout: opts.timeout });
  }

  /** The argv that runs `args` in the container, detached: it carries on without the caller. */
  detachedArgv(name: string, args: string[]): string[] {
    return ['podman', 'exec', '-d', name, ...args];
  }

  /** Make a named volume if it doesn't exist. */
  async createVolume(name: string): Promise<void> {
    const r = await this.run('podman', ['volume', 'create', '--ignore', name]);
    if (r.code !== 0) throw new Error(`could not create volume ${name}: ${r.stderr.trim()}`);
  }

  /** Where a named volume's files are on the host, or null if it doesn't exist. */
  async volumePath(name: string): Promise<string | null> {
    const r = await this.run('podman', ['volume', 'inspect', '--format', '{{.Mountpoint}}', name]);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }

  async removeVolume(name: string): Promise<void> {
    await this.run('podman', ['volume', 'rm', '-f', name]);
  }

  /** Build `tag` from the folder holding a Containerfile, unless it exists already. Slow the first time (minutes). */
  async ensureImage(tag: string, dir: string): Promise<void> {
    if ((await this.run('podman', ['image', 'exists', tag])).code === 0) return;
    const r = await this.run('nice', ['-n', '10', 'podman', 'build', '--cpu-quota', '400000', '--cpu-period', '100000', '-t', tag, dir], { timeout: 30 * 60_000 });
    if (r.code !== 0) throw new Error(`could not build ${tag}: ${(r.stderr || r.stdout).trim().split('\n').slice(-5).join('\n')}`);
  }

  /** Remove other tags of `repo` (older builds), ignoring ones still in use. */
  async pruneImages(repo: string, keep: string): Promise<void> {
    const r = await this.run('podman', ['images', '--format', '{{.Repository}}:{{.Tag}}', repo]);
    for (const tag of r.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && s !== keep))
      await this.run('podman', ['rmi', tag]);
  }
}

function envArgs(env: Record<string, string> = {}): string[] {
  return Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
}
