// Video transcripts for every turn in every scheme (#2936): one copy of each, read once. YouTube refuses an address after a
// handful of reads, so when it refuses this server the same read goes through a PC lent to the asking scheme (Cara,
// 2026-12-24: "Read through a lent PC"). The PC only passes on the two requests readVideo makes and checks them itself
// (public/machine-agent.mjs relayYouTube); the whole read is one address's, since YouTube signs the caption address for its asker.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Machine, Store } from './db.ts';
import { readVideo, Refused } from './youtube.ts';

/** The first agent that passes YouTube requests on (public/machine-agent.mjs AGENT_VERSION). */
export const YOUTUBE_AGENT = 11;
/** How long this server leaves YouTube alone once refused: it was still refused 8 hours on, and each try may extend it. */
const REST_MS = 60 * 60_000;
/** PCs one read tries. Two whole reads at the PC's own 20 s a request still end inside a Bash call's 2 minutes. */
const TRIES = 2;
const ANSWER_MS = 25_000;

export interface YouTubeDeps {
  dir: string;
  store: Pick<Store, 'listMachines' | 'machineRoles'>;
  online: (machineId: number) => boolean;
  /** Which of its owner's manners hold new work there (hours, battery, metered), or null. */
  held: (machineId: number) => string | null;
  send: (machineId: number, msg: { youtube: { id: string; url: string; body?: string } }) => boolean;
  get?: typeof fetch;
  now?: () => number;
}

const agentVersion = (m: Machine): number => {
  try {
    return Number(JSON.parse(m.report ?? 'null')?.agent) || 0;
  } catch {
    return 0;
  }
};

export class YouTubeReads {
  private d: YouTubeDeps;
  private refusedUntil = 0;
  private reading = new Map<string, Promise<string>>();
  private waiting = new Map<string, { machineId: number; done: (r: Response) => void }>();

  constructor(d: YouTubeDeps) {
    this.d = d;
  }

  /** The video as text, from the kept copy or YouTube. Throws with a one-line reason. */
  async read(video: string, projectId: number): Promise<string> {
    const file = join(this.d.dir, `${video}.txt`);
    const kept = await readFile(file, 'utf8').catch(() => '');
    if (kept) return kept;
    // By scheme too: another scheme may have a PC when this one has none.
    const key = `${projectId}:${video}`;
    let work = this.reading.get(key);
    if (!work) {
      work = this.fetchVideo(video, projectId).then(async (text) => {
        await this.keep(file, text).catch((err) => console.warn(`youtube: couldn't keep ${video}: ${err.message}`));
        return text;
      });
      this.reading.set(key, work);
      const over = () => void this.reading.delete(key);
      work.then(over, over);
    }
    return work;
  }

  // shortcut: nothing deletes a copy; a transcript is about 10 to 100 KB. Prune by age if the folder ever passes 1 GB.
  private async keep(file: string, text: string) {
    const part = `${file}.${randomBytes(4).toString('hex')}.part`;
    await mkdir(this.d.dir, { recursive: true });
    await writeFile(part, text);
    await rename(part, file);
  }

  private async fetchVideo(video: string, projectId: number): Promise<string> {
    const now = this.d.now ?? Date.now;
    let why = 'YouTube is refusing this server for now';
    if (now() >= this.refusedUntil) {
      try {
        return await readVideo(video, this.d.get);
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        this.refusedUntil = now() + REST_MS;
        why = err.message;
      }
    }
    const pcs = this.pcs(projectId);
    if (!pcs.length) throw new Error(`${why}, and no PC lent to this scheme is free to read it`);
    for (const pc of pcs) {
      try {
        return await readVideo(video, this.through(pc.id));
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        why += `; through ${pc.name}: ${err.message}`;
      }
    }
    throw new Error(why);
  }

  /** Connected PCs whose Tools role is lent to the scheme and whose owner's manners allow work now. A VM shares its PC's address, so one of them is enough. */
  private pcs(projectId: number): Machine[] {
    const hosts = new Set<number>();
    return this.d.store
      .listMachines()
      .filter((m) => this.d.online(m.id) && agentVersion(m) >= YOUTUBE_AGENT && this.d.held(m.id) === null && this.d.store.machineRoles(m.id).some((r) => r.role === 'tools' && r.on && r.projects.includes(projectId)))
      .filter((m) => !hosts.has(m.vm_of ?? m.id) && hosts.add(m.vm_of ?? m.id))
      .slice(0, TRIES);
  }

  /** A fetch that one PC makes. */
  private through(machineId: number): typeof fetch {
    return (async (url: string, init?: RequestInit) => {
      const id = randomBytes(12).toString('hex');
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => (this.waiting.delete(id), reject(new Error("the PC didn't answer"))), ANSWER_MS);
        this.waiting.set(id, { machineId, done: (r) => (clearTimeout(timer), this.waiting.delete(id), resolve(r)) });
        if (this.d.send(machineId, { youtube: { id, url, ...(typeof init?.body === 'string' ? { body: init.body } : {}) } })) return;
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(new Error('the PC went offline'));
      });
    }) as typeof fetch;
  }

  /** A PC's answer; false when no such request waits on that machine. */
  answer(machineId: number, a: { id?: unknown; status?: unknown; body?: unknown }): boolean {
    const w = typeof a.id === 'string' ? this.waiting.get(a.id) : undefined;
    if (!w || w.machineId !== machineId) return false;
    // 502: the PC couldn't reach YouTube, or said something that is no HTTP answer.
    const status = Number.isInteger(a.status) && Number(a.status) >= 200 && Number(a.status) <= 599 ? Number(a.status) : 502;
    w.done(new Response([204, 205, 304].includes(status) ? null : typeof a.body === 'string' ? a.body : '', { status }));
    return true;
  }
}
