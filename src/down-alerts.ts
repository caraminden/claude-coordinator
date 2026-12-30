// The watchdog's down alerts as Mandate items (#3098; Cara, 2026-12-29: "like we do with CI issues"). tools/watchdog.ts
// finds what is down and keeps it in its state file; every minute the live server puts each one it has called down in
// Mandate, as an alert for every admin and the owner of the app's home scheme, and clears it once it is back. While
// Citadel or Mandate is down nobody can do that, so the watchdog pushes to Mandate's devices itself
// (src/mandate-push.ts) and marks the entry `pushed`: its item then goes in quietly.
import { cap } from './ci-problems.ts';
import type { Project, Store, User } from './db.ts';
import { every, type Job } from './every.ts';
import type { Entry, WatchState } from './watchdog-state.ts';

type Sender = Pick<Project, 'id' | 'name'>;
/** Settings key: the items out, by the watchdog's key → who it comes from and who has it. */
const OUT = 'down-alerts';
type Out = Record<string, { from: Sender; users: number[] }>;

const itemKey = (key: string) => `down.${key.replace(/[^A-Za-z0-9._:-]+/g, '_')}`.slice(0, 128);
const titleOf = (key: string, e: Entry) => cap(key.startsWith('app:') ? `${e.title} is down: ${e.why}.` : `${e.title}: ${e.why}.`);

export interface DownAlertDeps {
  state: () => Promise<WatchState | null>;
  /** Citadel's own scheme, which what has no home scheme comes from. */
  own: () => Sender | null;
  /** Put (with `title`) or clear (null) a person's Mandate item; true once Mandate has it settled. */
  mandate: (from: Sender, person: User, key: string, title: string | null, quiet?: boolean) => Promise<boolean>;
}

export class DownAlerts {
  private store: Store;
  private deps: DownAlertDeps;
  private busy = false;
  private timer: Job | null = null;

  constructor(store: Store, deps: DownAlertDeps) {
    this.store = store;
    this.deps = deps;
  }

  start() {
    this.timer ??= every('down alerts', 60_000, () => this.tick());
  }

  stop() {
    this.timer?.stop();
    this.timer = null;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const state = await this.deps.state();
      if (!state) return; // no rounds: nothing says it is back either
      const out = this.store.getSetting<Out>(OUT) ?? {};
      const before = JSON.stringify(out);
      // Citadel's own entry is out of date by the time this runs: it is up.
      const down = Object.entries(state).filter(([key, e]) => key !== 'citadel' && e.alerted && !e.upAt);
      for (const [key, e] of down) await this.raise(key, e, out);
      for (const key of Object.keys(out)) if (!down.some(([k]) => k === key)) await this.clear(key, out);
      if (JSON.stringify(out) !== before) this.store.setSetting(OUT, out);
    } finally {
      this.busy = false;
    }
  }

  /** The item to everyone who should have it and doesn't yet: who Mandate didn't answer for is tried again next round. */
  private async raise(key: string, e: Entry, out: Out) {
    const app = key.startsWith('app:') ? this.store.getContraption(key.slice(4)) : undefined;
    const home = app?.home_scheme ? this.store.getProject(app.home_scheme) : undefined;
    const from = out[key]?.from ?? (home ? { id: home.id, name: home.name } : this.deps.own());
    if (!from) return;
    const o = (out[key] ??= { from, users: [] });
    const people = this.store.listUsers().filter((u) => (u.admin || u.id === home?.owner_id) && !u.disabled_at && this.store.contraptionEnabled('mandate', u.id));
    for (const u of people) if (!o.users.includes(u.id) && (await this.deps.mandate(o.from, u, itemKey(key), titleOf(key, e), e.pushed))) o.users.push(u.id);
  }

  private async clear(key: string, out: Out) {
    const { from, users } = out[key];
    const left: number[] = [];
    for (const id of users) {
      const u = this.store.getUser(id);
      if (u && !(await this.deps.mandate(from, u, itemKey(key), null))) left.push(id);
    }
    if (left.length) out[key] = { from, users: left };
    else delete out[key];
  }
}
