// Past Grunts' tokens (#3254): turn_grunts kept calls and cost from #948 on, but not tokens. Each row without them is
// looked up once in the transcripts still there: every Claude folder the server knows (Claude Code deletes its files
// after about 30 days) and the sessions Citadel keeps in state.db. All of it runs on a worker thread, one transcript at a
// time (13 GB of them on perigee), and only counts leave it. A row nothing proves stays empty.
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { gunzip as gunzipCb } from 'node:zlib';
import { StateDb, type Store } from './db.ts';
import { type GruntTokens, oneGrunt } from './grunts.ts';

const gunzip = promisify(gunzipCb);

/** Setting: the fill ran to its end, and what it found. */
export const GRUNTS_FILLED_KEY = 'grunt_tokens_filled';

type Found = GruntTokens & { agent_id: string };
interface Job {
  db: string;
  state: string;
  configDirs: string[];
}
type Message = { rows: Found[] } | { done: { empty: number; seen: number; filled: number } };

/** Fill the rows without tokens, once: a run a restart cut off starts over on what is still empty. `configDirs` are the Claude folders to look in. */
export async function fillGruntTokens(store: Store, configDirs: string[]): Promise<void> {
  if (store.getSetting(GRUNTS_FILLED_KEY) || !store.statePath) return;
  const job: Job = { db: store.path, state: store.statePath, configDirs };
  const done = await new Promise<object>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { gruntFill: job } });
    worker.on('message', (m: Message) => ('rows' in m ? store.fillGrunts(m.rows) : resolve(m.done)));
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`the Grunt token fill stopped (exit code ${code}) before it finished`)));
    worker.unref(); // after the listeners: adding one refs the worker again
  });
  store.setSetting(GRUNTS_FILLED_KEY, { at: Date.now(), ...done });
  console.log(`[grunts] past Grunts' tokens filled: ${JSON.stringify(done)}`);
}

/** Where a Grunt's transcript is: a file, or a path in state.db. Its meta file sits beside it. */
interface Source {
  path: string;
  stored: boolean;
}

async function fill({ db: dbPath, state: statePath, configDirs }: Job, post: (m: Message) => void) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 30_000 });
  const empty = db.prepare('SELECT g.agent_id, g.calls, t.session_id FROM turn_grunts g JOIN turns t ON t.id = g.turn_id WHERE g.input_tokens IS NULL').all() as { agent_id: string; calls: number; session_id: string | null }[];
  db.close();
  const want = new Map(empty.map((g) => [g.agent_id, [] as Source[]]));
  const sessions = new Set(empty.map((g) => g.session_id));
  const add = (path: string, stored: boolean) => want.get(/\/agent-(\w+)\.jsonl$/.exec(path)?.[1] ?? '')?.push({ path, stored });
  const list = (dir: string) => readdir(dir).catch(() => [] as string[]);

  // One person's accounts can share a projects folder through a link: read it once.
  const projects = new Set(await Promise.all(configDirs.map((d) => realpath(join(d, 'projects')).catch(() => null))));
  for (const dir of projects) {
    if (!dir) continue;
    for (const slug of await list(dir)) for (const session of await list(join(dir, slug))) if (sessions.has(session)) for (const name of await list(join(dir, slug, session, 'subagents'))) add(join(dir, slug, session, 'subagents', name), false);
  }
  const state = new StateDb(statePath);
  for (const path of state.gruntPaths()) add(path, true);
  const read = async ({ path, stored }: Source) => {
    if (!stored) return readFile(path, 'utf8').catch(() => '');
    const row = state.getData(path);
    return row ? (await gunzip(row.data)).toString('utf8') : '';
  };

  let rows: Found[] = [];
  let filled = 0;
  for (const g of empty) {
    let best: (Found & { calls: number }) | null = null;
    for (const s of want.get(g.agent_id)!) {
      try {
        const meta = JSON.parse((await read({ ...s, path: join(dirname(s.path), `agent-${g.agent_id}.meta.json`) })) || '{}');
        const got = oneGrunt(g.agent_id, meta, await read(s));
        if (!best || got.calls > best.calls) best = got;
      } catch {
        /* an unreadable copy proves nothing */
      }
      await sleep(20); // a gentle pace: nobody waits for this
    }
    // Fewer calls than the row saw: an older copy, or one cut short, so not its total.
    if (!best || best.input_tokens === null || best.calls < g.calls) continue;
    const { agent_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens } = best;
    rows.push({ agent_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens });
    filled++;
    if (rows.length >= 100) {
      post({ rows });
      rows = [];
    }
  }
  state.close();
  if (rows.length) post({ rows });
  post({ done: { empty: empty.length, seen: [...want.values()].filter((s) => s.length).length, filled } });
}

if (!isMainThread && workerData?.gruntFill) await fill(workerData.gruntFill as Job, (m) => parentPort!.postMessage(m));
