// The child behind src/app-copy.ts (#1884): copies an app's live DATA_DIR into a new folder, reading the live one only.
// Databases by SQLite's own backup in one step, so a copy taken while the app writes is of one moment; with `files`, the
// rest too. Run as a child, so a big copy never holds the server's thread and can be stopped: its argument is one JSON
// CopyAsk, its one line of output a CopyResult or { error }. It exits when its stdin closes, so it never outlives the server.
import { constants } from 'node:fs';
import { chmod, copyFile as copyPlain, lstat, mkdir, open, readdir, realpath, rm, statfs } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import type { CopyAsk } from './app-copy.ts';
import { copyFile } from './db-copy.ts';
import { human, type CopyResult } from './mcp-text.ts';

/** Files that never leave the live folder: env files, keys and logins by name, or in a folder so named. Never a database: a secret inside one is copied with it. */
const SECRET = /^\.env|\.env$|^\.(netrc|npmrc|pgpass|git-credentials)$|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|key|p8|p12|pfx|jks|keystore)$|secret|credential|token|password/i;
/** Folders that never do, whole. */
const SECRET_DIR = /^\.?(secrets?|credentials?|tokens?|passwords?|keys|ssh|aws|gnupg)$/i;
/** SQLite's own files beside a database: the backup reads them, so they are never copied. */
const SIDE = /-(wal|shm|journal)$/;

async function isDatabase(file: string): Promise<boolean> {
  const f = await open(file, 'r');
  try {
    const { bytesRead, buffer } = await f.read(Buffer.alloc(16), 0, 16, 0);
    return bytesRead === 16 && buffer.toString('latin1') === 'SQLite format 3\0';
  } finally {
    await f.close();
  }
}

interface Found {
  name: string;
  bytes: number;
  db: boolean;
}

/** The app removed it meanwhile, or it can't be read: left out, and said so, rather than failing the copy. */
const lost = (name: string, out: string[]) => (err: NodeJS.ErrnoException) => {
  if (err.code !== 'ENOENT' && err.code !== 'EACCES') throw err;
  out.push(name);
  return null;
};

/** A folder no copy takes, by its path from the data folder. */
const shutDir = (rel: string) => rel === 'backups' || SECRET_DIR.test(rel.split(sep).at(-1)!);
const isSecret = (name: string) => name.split(sep).some((part) => SECRET.test(part));

/** Why `path`, one a caller named, can't be copied from `root`, or its plain relative form. */
async function named(root: string, path: string): Promise<{ rel: string } | { why: string }> {
  const rel = normalize(path).replace(/\/+$/, '');
  if (isAbsolute(path)) return { why: "is a full path: give it relative to the app's data folder" };
  if (rel === '..' || rel.startsWith(`..${sep}`)) return { why: "leads out of the app's data folder" };
  if (rel === '.') return { why: 'is the whole data folder: leave paths out for that' };
  const parts = rel.split(sep);
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join(sep);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(join(root, at));
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { why: "isn't in the app's data folder" };
      if (code === 'EACCES') return { why: "can't be read" };
      throw err;
    }
    if (st.isSymbolicLink()) return { why: `${i < parts.length ? `goes through ${at}, which is` : 'is'} a link, and links are never copied` };
    if (st.isDirectory() ? shutDir(at) : !st.isFile()) return { why: `is always left out${i < parts.length ? ` (${at}/ is)` : ''}` };
    if (st.isFile() && i < parts.length) return { why: "isn't in the app's data folder" };
  }
  return { rel };
}

/** Every file under `root` that may be copied, or under the `only` paths in it; the names left out go in `out`. Links are never followed. */
async function find(root: string, out: string[], only?: string[]): Promise<Found[]> {
  const found: Found[] = [];
  const file = async (name: string) => {
    const db = await isDatabase(join(root, name)).catch(lost(name, out));
    const st = db === null ? null : await lstat(join(root, name)).catch(lost(name, out));
    if (st) found.push({ name, bytes: st.size, db: db === true });
  };
  const walk = async (rel: string) => {
    for (const e of (await readdir(join(root, rel), { withFileTypes: true }).catch(lost(rel, out))) ?? []) {
      const name = join(rel, e.name);
      if (e.isDirectory() ? shutDir(name) : !e.isFile()) out.push(name);
      else if (e.isDirectory()) await walk(name);
      else await file(name);
    }
  };
  if (!only) await walk('');
  else {
    const bad: string[] = [];
    // A path inside another one named is already coming with it.
    const rels = new Set<string>();
    for (const path of only) {
      const r = await named(root, path);
      if ('why' in r) bad.push(`${path} ${r.why}`);
      else rels.add(r.rel);
    }
    for (const rel of rels) {
      if ([...rels].some((o) => rel.startsWith(o + sep))) continue;
      if ((await lstat(join(root, rel))).isDirectory()) await walk(rel);
      // A log named without its database would otherwise be copied raw.
      else if (SIDE.test(rel) && (await isDatabase(join(root, rel.replace(SIDE, ''))).catch(() => false))) bad.push(`${rel} is part of a database: name ${rel.replace(SIDE, '')}`);
      else {
        await file(rel);
        if (found.at(-1)?.name === rel && !found.at(-1)!.db && isSecret(rel)) bad.push(`${rel} is always left out (named like a key or a secret)`);
        // Its log counts toward the size, as in a folder that holds both.
        const wal = found.at(-1)?.name === rel && found.at(-1)!.db ? await lstat(join(root, `${rel}-wal`)).catch(() => null) : null;
        if (wal?.isFile()) found.push({ name: `${rel}-wal`, bytes: wal.size, db: false });
      }
    }
    if (bad.length) throw new Error(`${bad.join('; ')}. Fix the list and ask again`);
  }
  return found;
}

/** The biggest folders (and files) in `found`, one level down, or as deep as it first splits: what to leave out of the next ask. */
function biggest(found: Found[]): string {
  for (let depth = 1; ; depth++) {
    const sizes = new Map<string, number>();
    for (const f of found) {
      const parts = f.name.split(sep);
      const at = parts.slice(0, depth).join(sep) + (parts.length > depth ? '/' : '');
      sizes.set(at, (sizes.get(at) ?? 0) + f.bytes);
    }
    if (sizes.size === 1 && [...sizes.keys()][0].endsWith('/')) continue;
    return [...sizes]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, n]) => `${name} (${human(n)})`)
      .join(', ');
  }
}

export async function copyData({ from, to, files: all, paths, cap, spare, there }: CopyAsk): Promise<CopyResult> {
  const root = await realpath(from).catch(() => null);
  if (!root) throw new Error(`The app has no data folder (${from}) to copy yet`);
  const left_out: string[] = [];
  const found = await find(root, left_out, paths);
  // Named paths are what it copies, whatever is in them.
  const files = all || !!paths;
  const dbs = found.filter((f) => f.db);
  if (!dbs.length && !files) throw new Error('The app has no SQLite database in its data folder: name the folders and files you need in paths, or ask with files: true for all of them');
  const side = new Set(dbs.flatMap((d) => ['-wal', '-shm', '-journal'].map((s) => d.name + s)));
  const rest = found.filter((f) => !f.db && !(SIDE.test(f.name) && side.has(f.name)));
  left_out.push(...rest.filter((f) => isSecret(f.name)).map((f) => f.name));
  const plain = files ? rest.filter((f) => !isSecret(f.name)) : [];
  if (paths && !dbs.length && !plain.length) throw new Error(`Nothing in those paths can be copied: they are empty${left_out.length ? `, or hold only what is always left out (${left_out.slice(0, 20).join(', ')})` : ''}`);
  // A database's WAL can hold as much again as its file.
  const counted = [...dbs, ...plain, ...found.filter((f) => f.name.endsWith('-wal') && side.has(f.name))];
  const bytes = counted.reduce((n, f) => n + f.bytes, 0);
  if (bytes > cap) throw new Error(`That is ${human(bytes)}, over the ${human(cap)} a copy may take. The biggest in it: ${biggest(counted)}. Ask again with paths: a list of only the folders and files you need`);
  if (there !== undefined && bytes > there) throw new Error(`Not enough disk on the computer this turn runs on: it can take ${human(Math.max(0, there))} and keep what must stay free, and this is ${human(bytes)}. Name less in paths`);
  await mkdir(to, { mode: 0o700 });
  const disk = await statfs(to);
  const free = disk.bavail * disk.bsize;
  if (free - bytes < spare) throw new Error(`Not enough disk: a ${human(bytes)} copy would leave ${human(Math.max(0, free - bytes))} free, under the ${human(spare)} kept free`);
  let copied = 0;
  for (const f of [...dbs, ...plain]) {
    const dest = join(to, f.name);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    if (f.db) await copyFile(join(root, f.name), dest).catch((err) => Promise.reject(new Error(`Copying ${f.name} failed: ${err.message}`)));
    else if ((await copyPlain(join(root, f.name), dest, constants.COPYFILE_FICLONE).catch(lost(f.name, left_out))) === null) continue;
    else copied++;
    await chmod(dest, 0o600);
  }
  return { databases: await Promise.all(dbs.map(async (d) => ({ name: d.name, bytes: (await lstat(join(to, d.name))).size }))), files: copied, left_out, bytes };
}

if (import.meta.main) {
  process.umask(0o077);
  process.stdin.on('end', () => process.exit(1)).resume();
  const ask = JSON.parse(process.argv[2]) as CopyAsk;
  copyData(ask).then(
    (r) => process.stdout.write(JSON.stringify(r), () => process.exit(0)),
    async (err) => {
      await rm(ask.to, { recursive: true, force: true });
      process.stdout.write(JSON.stringify({ error: String(err?.message ?? err) }), () => process.exit(0));
    },
  );
}
