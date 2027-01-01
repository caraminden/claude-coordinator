// Desktop apps' update feeds (#1148; Josh, 2026-11-19: "A small launcher exe", "SHA-256 in the feed", "Auto from CI, plus
// by hand"). A scheme's Windows app ships as a zip of its build; Citadel keeps the newest few under the scheme's folder,
// <DATA_DIR>/projects/<id>/desktop/<app>/, and serves feed.json, the zips, the launcher (kit/desktop-launcher) and a
// first-install zip on open routes (src/routes/desktop.ts), so the launcher on a PC needs no login. The launcher installs
// whatever build feed.json names when it isn't the one it runs and never failed there: a roll back is the feed naming an
// older build. Numbers are Citadel's own, one past the newest it has published.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { LauncherBuild } from './desktop-launcher.ts';
import { projectDir } from './workspace.ts';
import { execFile } from './program-thread.ts';

const run = promisify(execFile);

/** An app's name in URLs and on the PC (its install folder and launcher, <app>.exe). */
export const DESKTOP_APP = /^[a-z][a-z0-9-]{0,39}$/;
/** How the launcher knows a new build started: it writes the file CITADEL_STARTED_FILE names, or it is still running after 30 s. */
export const STARTED = ['file', 'alive'] as const;
export type Started = (typeof STARTED)[number];
/** Builds kept besides the current one's: older ones go. */
export const KEEP = 3;
/** The biggest build accepted. */
export const MAX_BUILD = 2 * 1024 ** 3;

export interface DesktopBuild {
  build: number;
  /** The exe the launcher starts, relative to the build's folder ("TestApp.exe", "bin/App.exe"). */
  exe: string;
  started: Started;
  /** Its zip's name in the app's folder: <app>-<build>.zip. */
  zip: string;
  sha256: string;
  size: number;
  /** What the scheme calls it ("1.4.2"), and the commit it was built from, when known. */
  version?: string;
  commit?: string;
  /** Where it came from: "ci:<run id>" or "file:<name>"; a CI run is published once. */
  source?: string;
  /** Who published it: a minion "#N", a person's login, or "ci". */
  by?: string;
  at: number;
}

/** An app's feed.json on disk: the build people get and the builds kept. */
export interface DesktopIndex {
  app: string;
  /** Its name on the PC (window titles, the launcher's messages). */
  title?: string;
  current: number;
  /** Newest first. */
  builds: DesktopBuild[];
  /** The CI run (`ci:<run id>`) the feed last followed: a later by-hand publish stands until CI moves on, a restart too. */
  ci?: string;
  /** Why CI runs couldn't be published, by run id, so a restart still says it; a run that is published goes from here. */
  failed?: Record<string, string>;
}

/** Why a run wasn't published when its build never reached the CI store (2RE4), and how long that may take. */
export const NO_FILE = "its build isn't in the CI store";
export const NO_FILE_MS = 30 * 60_000;

/** A build's CI run, when it came from one ("ci:<run id>"). */
export const ciRun = (source: string | undefined): number | null => (/^ci:\d+$/.test(source ?? '') ? Number(source!.slice(3)) : null);

/** `failed` without `source`'s run; undefined when none is left (so the key leaves the file). */
function failedBut(failed: DesktopIndex['failed'], source: string | undefined): DesktopIndex['failed'] {
  const left = Object.fromEntries(Object.entries(failed ?? {}).filter(([run]) => `ci:${run}` !== source));
  return Object.keys(left).length ? left : undefined;
}

export interface PublishAsk {
  projectId: number;
  app: string;
  /** A .zip, .tar.gz or .tgz of the build, or the .exe alone. */
  file: string;
  /** The exe to start inside it; found when the build's top folder has exactly one. */
  exe?: string;
  started?: Started;
  title?: string;
  version?: string;
  commit?: string;
  source?: string;
  by?: string;
  /** CI's own publish: the feed follows this run, and the run it followed last is a no-op (ciPublisher). */
  follow?: boolean;
}

export interface Published {
  build: DesktopBuild;
  /** That source was already published: nothing new was made, and the feed now names that build. */
  already?: boolean;
  /** With already: the settings asked for that differ from that build's, which keeps its own (its title does apply). */
  ignored?: ('exe' | 'started' | 'version')[];
  /** The feed's and the first-install zip's paths on Citadel's address. */
  feed: string;
  install: string;
}

/** A refusal people can act on (the route's 400). */
export class DesktopError extends Error {}

export function desktopPaths(projectId: number, app: string) {
  const base = `/api/desktop/${projectId}/${app}`;
  return { feed: `${base}/feed.json`, install: `${base}/install.zip` };
}

export class DesktopFeeds {
  private dataDir: string;
  /** One publish or install zip at a time per app. */
  private queues = new Map<string, Promise<unknown>>();
  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  dir(projectId: number, app: string): string {
    if (!DESKTOP_APP.test(app)) throw new DesktopError(`An app's name is lower case letters, digits and dashes, starting with a letter: not "${app}"`);
    return join(projectDir(this.dataDir, projectId), 'desktop', app);
  }

  async index(projectId: number, app: string): Promise<DesktopIndex | null> {
    try {
      const x = JSON.parse(await readFile(join(this.dir(projectId, app), 'feed.json'), 'utf8')) as DesktopIndex;
      return x && Number.isInteger(x.current) && Array.isArray(x.builds) ? x : null;
    } catch {
      return null;
    }
  }

  /** A scheme's apps that have a build. */
  async apps(projectId: number): Promise<DesktopIndex[]> {
    const names = await readdir(join(projectDir(this.dataDir, projectId), 'desktop')).catch(() => [] as string[]);
    const out = await Promise.all(names.filter((n) => DESKTOP_APP.test(n)).map((n) => this.index(projectId, n)));
    return out.filter((x): x is DesktopIndex => !!x?.builds.length);
  }

  /** What the launcher reads: the current build, and the newest launcher when there is one. */
  static feed(index: DesktopIndex, launcher: LauncherBuild | null) {
    const b = index.builds.find((x) => x.build === index.current);
    if (!b) return null;
    return {
      app: index.app,
      ...(index.title ? { title: index.title } : {}),
      build: b.build,
      exe: b.exe,
      started: b.started,
      zip: b.zip,
      sha256: b.sha256,
      size: b.size,
      ...(b.version ? { version: b.version } : {}),
      ...(b.commit ? { commit: b.commit } : {}),
      at: b.at,
      ...(launcher ? { launcher: { version: launcher.version, file: 'launcher.exe', sha256: launcher.sha256, size: launcher.size } } : {}),
    };
  }

  /** A kept build's zip, by its name; null for any other name. */
  async zip(projectId: number, app: string, name: string): Promise<string | null> {
    const index = await this.index(projectId, app);
    const b = index?.builds.find((x) => x.zip === name);
    return b ? this.kept(projectId, app, b) : null;
  }

  /** A build's zip on disk, only as the server names it and as a plain file: the folder sits on the projects mount minions' containers can write. */
  private async kept(projectId: number, app: string, b: DesktopBuild): Promise<string | null> {
    if (b.zip !== `${app}-${b.build}.zip`) return null;
    const p = join(this.dir(projectId, app), b.zip);
    return (await lstat(p).catch(() => null))?.isFile() ? p : null;
  }

  publish(ask: PublishAsk): Promise<Published> {
    return this.queued(`${ask.projectId}/${ask.app}`, () => this.publishNow(ask));
  }

  private async publishNow(ask: PublishAsk): Promise<Published> {
    const dir = this.dir(ask.projectId, ask.app);
    const started = ask.started ?? 'file';
    if (!(STARTED as readonly string[]).includes(started)) throw new DesktopError(`started is one of ${STARTED.join(', ')}`);
    if (ask.exe !== undefined && !exeName(ask.exe)) throw new DesktopError(`exe is a path to an .exe inside the build, like "App.exe" or "bin/App.exe": not "${ask.exe}"`);
    await mkdir(dir, { recursive: true });
    // What an interrupted publish or install zip left (2RE7): both are queued per app, so nothing here is in use.
    for (const old of await readdir(dir)) if (/^\.(in|install)-/.test(old)) await rm(join(dir, old), { recursive: true, force: true });
    const index: DesktopIndex = (await this.index(ask.projectId, ask.app)) ?? { app: ask.app, current: 0, builds: [] };
    const was = index.title;
    if (ask.title?.trim()) index.title = ask.title.trim().slice(0, 80);
    const paths = desktopPaths(ask.projectId, ask.app);
    // A CI run (or a roll back to one) that is already here: the feed names it again, no new number.
    const seen = ask.source ? index.builds.find((b) => b.source === ask.source) : undefined;
    if (seen) {
      if (ask.follow && index.ci === ask.source) return { build: seen, already: true, ...paths };
      const next = { ...index, current: seen.build, ...(ask.follow ? { ci: ask.source } : {}), failed: failedBut(index.failed, ask.source) };
      if (index.current !== next.current || index.ci !== next.ci || index.title !== was || index.failed?.[String(ciRun(ask.source))]) await writeIndex(dir, next);
      // The build's zip is already made, so its own settings stay; the reply names any asked to change (#1522).
      const asked = { exe: ask.exe, started: ask.started, version: ask.version ? String(ask.version).slice(0, 40) : undefined };
      const ignored = (Object.keys(asked) as (keyof typeof asked)[]).filter((k) => asked[k] !== undefined && asked[k] !== seen[k]);
      return { build: seen, already: true, ...(ignored.length ? { ignored } : {}), ...paths };
    }
    const st = await stat(ask.file).catch(() => null);
    if (!st?.isFile()) throw new DesktopError(`No file at ${ask.file}`);
    if (st.size > MAX_BUILD) throw new DesktopError(`The build is ${st.size} bytes; the most is ${MAX_BUILD}`);
    const tmp = await mkdtemp(join(dir, '.in-'));
    try {
      const root = await unpack(ask.file, join(tmp, 'x'));
      const exe = ask.exe ?? (await onlyExe(root));
      const exeAt = await lstat(join(root, ...exe.split('/'))).catch(() => null);
      if (!exeAt?.isFile()) throw new DesktopError(`The build has no ${exe}: give exe, its path inside the build`);
      const build = Math.max(0, ...index.builds.map((b) => b.build)) + 1;
      const zip = `${ask.app}-${build}.zip`;
      await zipFolder(root, join(tmp, zip));
      const { sha256, size } = await digest(join(tmp, zip));
      await rename(join(tmp, zip), join(dir, zip));
      const entry: DesktopBuild = {
        build,
        exe,
        started,
        zip,
        sha256,
        size,
        at: Date.now(),
        ...(ask.version ? { version: String(ask.version).slice(0, 40) } : {}),
        ...(ask.commit ? { commit: String(ask.commit).slice(0, 40) } : {}),
        ...(ask.source ? { source: ask.source } : { source: `file:${basename(ask.file)}` }),
        ...(ask.by ? { by: ask.by } : {}),
      };
      const builds = [entry, ...index.builds];
      const kept = builds.slice(0, KEEP);
      await writeIndex(dir, { ...index, current: build, builds: kept, ...(ask.follow ? { ci: ask.source } : {}), failed: failedBut(index.failed, ask.source) });
      for (const b of builds.slice(KEEP)) await rm(join(dir, b.zip), { force: true });
      return { build: entry, ...paths };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Keep why CI run `run` couldn't be published; the newest few runs' only. */
  noteFailed(projectId: number, app: string, run: number, why: string): Promise<void> {
    return this.queued(`${projectId}/${app}`, async () => {
      const dir = this.dir(projectId, app);
      await mkdir(dir, { recursive: true });
      const index: DesktopIndex = (await this.index(projectId, app)) ?? { app, current: 0, builds: [] };
      const all: Record<string, string> = { ...index.failed, [run]: why };
      const kept = Object.entries(all).sort(([a], [b]) => Number(b) - Number(a));
      await writeIndex(dir, { ...index, failed: Object.fromEntries(kept.slice(0, 20)) });
    });
  }

  /**
   * The first-install zip: an <app>/ folder with the launcher as <app>.exe, launcher.json pointing at `feedUrl`, and
   * the current build already unpacked, so the first start needs no download. Made once per build, feed and launcher.
   */
  install(projectId: number, app: string, feedUrl: string, launcher: LauncherBuild): Promise<string | null> {
    return this.queued(`${projectId}/${app}`, async () => {
      const dir = this.dir(projectId, app);
      const index = await this.index(projectId, app);
      const b = index?.builds.find((x) => x.build === index.current);
      const src = index && b ? await this.kept(projectId, app, b) : null;
      if (!index || !b || !src) return null;
      const key = createHash('sha256').update(`${b.build} ${b.sha256} ${feedUrl} ${launcher.sha256}`).digest('hex').slice(0, 16);
      // Named by build: one per address Citadel is reached at, and those of older builds go.
      const name = `install-${b.build}-${key}.zip`;
      const out = join(dir, name);
      if ((await lstat(out).catch(() => null))?.isFile()) return out;
      const tmp = await mkdtemp(join(dir, '.install-'));
      try {
        const top = join(tmp, app);
        await mkdir(join(top, 'versions'), { recursive: true });
        await copyFile(launcher.path, join(top, `${app}.exe`));
        await writeFile(join(top, 'launcher.json'), JSON.stringify({ app, feed: feedUrl, ...(index.title ? { title: index.title } : {}) }, null, 2));
        await writeFile(join(top, 'state.json'), JSON.stringify({ current: { id: b.build, exe: b.exe, started: b.started }, failed: [] }, null, 2));
        await unzip(src, join(top, 'versions', String(b.build)));
        await zipFolder(tmp, join(tmp, name));
        for (const old of await readdir(dir)) if (/^install-\d+-[0-9a-f]+\.zip$/.test(old) && !old.startsWith(`install-${b.build}-`)) await rm(join(dir, old), { force: true });
        await rename(join(tmp, name), out);
        return out;
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }

  private queued<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(fn, fn);
    this.queues.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
}

/** A relative path to an .exe with no way out of its folder. */
function exeName(exe: unknown): exe is string {
  return typeof exe === 'string' && /\.exe$/i.test(exe) && !exe.startsWith('/') && !exe.includes('\\') && !exe.includes('\0') && exe.split('/').every((s) => s && s !== '.' && s !== '..');
}

/** Unpack a build into `into`; the folder that holds it (a lone top folder is stripped). Refuses links and odd files. */
/** What an archive unpacks to, read from its listing before anything is written: a small zip can unpack to fill the disk. */
const MAX_UNPACKED = 8 * 1024 ** 3;
const UNPACKED_SIZE = 'import sys,tarfile,zipfile\nf=sys.argv[1]\nprint(sum(i.file_size for i in zipfile.ZipFile(f).infolist()) if zipfile.is_zipfile(f) else sum(m.size for m in tarfile.open(f)))';

async function unpack(file: string, into: string): Promise<string> {
  await mkdir(into, { recursive: true });
  const name = basename(file).toLowerCase();
  try {
    const archive = name.endsWith('.zip') || name.endsWith('.tar.gz') || name.endsWith('.tgz');
    if (archive) {
      const { stdout } = await run('python3', ['-I', '-c', UNPACKED_SIZE, file], { maxBuffer: 1 << 20, timeout: 10 * 60_000 });
      if (!(Number(stdout) <= MAX_UNPACKED)) throw new DesktopError(`The build unpacks to ${stdout.trim()} bytes; the most is ${MAX_UNPACKED}`);
    }
    if (name.endsWith('.zip')) await unzip(file, into);
    else if (archive) await run('tar', ['-xzf', file, '-C', into, '--no-same-owner', '--no-same-permissions'], { maxBuffer: 1 << 20, timeout: 10 * 60_000 });
    else if (name.endsWith('.exe')) await copyFile(file, join(into, basename(file)));
    else throw new DesktopError('A build is a .zip, .tar.gz or .tgz of its folder, or the .exe alone');
  } catch (err) {
    if (err instanceof DesktopError) throw err;
    throw new DesktopError(
      `Couldn't unpack ${basename(file)}: ${String((err as { stderr?: string }).stderr || (err as Error).message)
        .trim()
        .slice(0, 300)}`,
    );
  }
  let count = 0;
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (!e.isFile()) throw new DesktopError(`The build holds a link or special file (${relative(into, p)}): only plain files and folders`);
      else count++;
    }
  };
  await walk(into);
  if (!count) throw new DesktopError('The build is empty');
  const top = await readdir(into, { withFileTypes: true });
  return top.length === 1 && top[0].isDirectory() ? join(into, top[0].name) : into;
}

/** The one .exe at the top of a build. */
async function onlyExe(root: string): Promise<string> {
  const exes = (await readdir(root)).filter((n) => /\.exe$/i.test(n));
  if (exes.length === 1) return exes[0];
  throw new DesktopError(exes.length ? `The build has ${exes.length} .exe files at its top (${exes.join(', ')}): give exe, the one to start` : 'The build has no .exe at its top: give exe, its path inside the build');
}

// Python's zipfile, which every Linux box has (zip and unzip often aren't), and which drops "../" and absolute names on
// extracting and writes no links.
const zipfile = (args: string[], cwd?: string) => run('python3', ['-I', '-m', 'zipfile', ...args], { cwd, maxBuffer: 1 << 20, timeout: 10 * 60_000 });
const unzip = (file: string, into: string) => zipfile(['-e', file, into]);

/** Zip a folder's contents (not the folder itself). */
async function zipFolder(folder: string, out: string) {
  const items = (await readdir(folder)).filter((n) => join(folder, n) !== out);
  await zipfile(['-c', out, ...items], folder);
}

async function digest(file: string): Promise<{ sha256: string; size: number }> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return { sha256: h.digest('hex'), size: (await stat(file)).size };
}

async function writeIndex(dir: string, index: DesktopIndex) {
  const tmp = join(dir, `.feed-${process.pid}-${Date.now()}.json`);
  await writeFile(tmp, JSON.stringify(index, null, 2));
  await rename(tmp, join(dir, 'feed.json'));
}

/** A ci target's desktop app, from citadel-app.json's `targets` (`"desktop": { "app": "peek", "exe": "Peek.exe" }`). */
export interface DesktopTarget {
  app: string;
  exe?: string;
  started?: Started;
  title?: string;
}

export interface CiPublishDeps {
  feeds: DesktopFeeds;
  /** The run's release build in the CI store, as a path on this server; null until it is there. */
  file: (projectId: number, run: number) => Promise<string | null>;
  /** News for the scheme's Taskmaster. */
  tell: (projectId: number, text: string) => void;
  log?: (msg: string) => void;
  now?: () => number;
}

/**
 * Publishes the build a ci target with a desktop app has out (Josh, 2026-11-19: "Auto from CI, plus by hand"): its newest
 * released run, or the run a roll back pins. The index keeps the run it followed last, so a by-hand publish stands until CI
 * moves to another run, through restarts too. A run that failed to publish isn't tried again until the server restarts,
 * and its failure is kept in the index meanwhile, so the retry failing the same way is no news (2RE4). One whose build isn't
 * in the CI store after NO_FILE_MS is said once, and still goes out if it comes. `failed` says why a run isn't out, so its
 * target's card shows it as a failed try rather than live (#1522).
 */
export function ciPublisher(d: CiPublishDeps) {
  const now = d.now ?? Date.now;
  const failed = new Map<string, string>();
  /** Failed since the start: not tried again. A failure from before it is, though it shows as failed till then. */
  const tried = new Set<string>();
  const busy = new Set<string>();
  /** When each run was first seen with no build in the CI store. */
  const missing = new Map<string, number>();
  const publish = (t: { projectId: number; name: string; desktop: DesktopTarget }, run: { id: number; sha: string }) => {
    const key = `${t.projectId}/${t.desktop.app}/${run.id}`;
    if (tried.has(key) || busy.has(key)) return;
    busy.add(key);
    return (async () => {
      const index = await d.feeds.index(t.projectId, t.desktop.app);
      if (index?.ci === `ci:${run.id}`) return;
      const had = index?.failed?.[String(run.id)];
      if (had) failed.set(key, had);
      /** Kept and told, unless the same failure was before. */
      const fail = async (why: string, text: string) => {
        const before = had ?? failed.get(key);
        failed.set(key, why);
        if (before === why) return;
        await d.feeds.noteFailed(t.projectId, t.desktop.app, run.id, why).catch((err) => d.log?.(`desktop: keeping ${key}'s failure failed: ${(err as Error).message}`));
        d.tell(t.projectId, text);
      };
      const file = await d.file(t.projectId, run.id);
      if (!file) {
        const since = missing.get(key) ?? now();
        missing.set(key, since);
        if (now() - since >= NO_FILE_MS)
          await fail(
            NO_FILE,
            `${t.name}: CI run ${run.id}'s build isn't in the CI store after ${NO_FILE_MS / 60_000} minutes (a kind=release .zip, .tgz, .tar.gz or .exe), so it can't go on the ${t.desktop.app} desktop feed. PCs keep the build they have. Upload it from that run (citadel:ci-store) and it goes out by itself; the next green run tries again, or publish_desktop publishes a build by hand.`,
          );
        return;
      }
      try {
        const out = await d.feeds.publish({ projectId: t.projectId, app: t.desktop.app, file, exe: t.desktop.exe, started: t.desktop.started, title: t.desktop.title ?? t.name, commit: run.sha, source: `ci:${run.id}`, by: 'ci', follow: true });
        failed.delete(key);
        missing.delete(key);
        if (!out.already) d.tell(t.projectId, `${t.name}: published desktop build ${out.build.build} of ${t.desktop.app} from CI run ${run.id} (${run.sha.slice(0, 9)}). PCs switch to it on the start after next (one start downloads it, the next tries it); a first install is at ${out.install}.`);
      } catch (err) {
        tried.add(key);
        const why = (err as Error).message;
        d.log?.(`desktop: publishing ${key} failed: ${why}`);
        await fail(why, `${t.name}: couldn't publish CI run ${run.id}'s build to the ${t.desktop.app} desktop feed: ${why}. PCs keep the build they have. Fix the build or citadel-app.json's desktop settings; the next green run tries again, or publish_desktop publishes a build by hand.`);
      }
    })().finally(() => busy.delete(key));
  };
  return Object.assign(publish, { failed: (projectId: number, app: string, run: number) => failed.get(`${projectId}/${app}/${run}`) ?? null });
}

/** A target override's `desktop`, kept when well formed. */
export function desktopTargetOf(x: unknown): DesktopTarget | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.app !== 'string' || !DESKTOP_APP.test(o.app)) return null;
  return {
    app: o.app,
    ...(exeName(o.exe) ? { exe: o.exe } : {}),
    ...((STARTED as readonly unknown[]).includes(o.started) ? { started: o.started as Started } : {}),
    ...(typeof o.title === 'string' && o.title.trim() ? { title: o.title.trim().slice(0, 80) } : {}),
  };
}
