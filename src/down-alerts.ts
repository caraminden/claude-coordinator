// The watchdog's down alerts in Mandate (#3098; Cara, 2026-12-29: "like we do with CI issues"). tools/watchdog.ts finds
// what is down and keeps it in its state file; every minute the live server makes what it has called down one alert item
// for each person who hears (its people()). One item however much is down, as CI health's (Cara, 2026-11-11: "bundle the
// CI failure alerts from mandate into one"): it rings when something new goes down, its words change in silence, and it is
// cleared once all is back. While Citadel or Mandate is down nobody can do that, so the watchdog pushes to people's
// Mandate devices itself (src/mandate-push.ts) and notes whose, and what they had that way doesn't ring here again.
import { cap } from './ci-problems.ts';
import type { Project, Store, User } from './db.ts';
import { every, type Job } from './every.ts';
import type { Entry, WatchState } from './watchdog-state.ts';

/** Who the item comes from in Mandate: no scheme's id, so people can switch down alerts off there alone. */
export const DOWN_SENDER = { id: 999_999_999, name: 'Down alerts' };
const ITEM = 'down.open';
/** Settings key: who has the item, by user id → its words, whether it went in without a ring, and what it covers. */
const OUT = 'down-alerts';
type Out = Record<string, { title: string; quiet: boolean; keys: string[] }>;

const line = (key: string, e: Entry) => (key.startsWith('app:') ? `${e.title} is down: ${e.why}` : `${e.title}: ${e.why}`);
const words = (down: [string, Entry][]) => cap(`${down.length > 1 ? `${down.length} things are down. ` : ''}${down.map(([k, e]) => line(k, e)).join('; ')}.`);

export interface DownAlertDeps {
  state: () => Promise<WatchState | null>;
  /** Put (with `title`) or clear (null) a person's Mandate item; true once Mandate has it settled. */
  mandate: (from: Pick<Project, 'id' | 'name'>, person: User, key: string, title: string | null, quiet?: boolean) => Promise<boolean>;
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
      const owner = (key: string) => {
        const home = key.startsWith('app:') && this.store.getContraption(key.slice(4))?.home_scheme;
        return home ? this.store.getProject(home)?.owner_id : undefined;
      };
      for (const u of this.store.listUsers()) {
        const on = !u.disabled_at && this.store.contraptionEnabled('mandate', u.id);
        await this.settle(
          u,
          down.filter(([key]) => on && (u.admin || owner(key) === u.id)),
          out,
        );
      }
      if (JSON.stringify(out) !== before) this.store.setSetting(OUT, out);
    } finally {
      this.busy = false;
    }
  }

  /** One person's item brought up to date; what Mandate didn't take is tried again next round. */
  private async settle(u: User, down: [string, Entry][], out: Out) {
    const had = out[u.id];
    const title = down.length ? words(down) : null;
    if (!had && !title) return;
    const rings = down.some(([key, e]) => !had?.keys.includes(key) && !e.pushed?.includes(u.id));
    if (had?.title === title && !rings) return;
    // Mandate rings only for a new item, so one that must ring again is cleared first.
    if (had && (!title || rings)) {
      if (!(await this.deps.mandate(DOWN_SENDER, u, ITEM, null))) return;
      delete out[u.id];
    }
    if (!title) return;
    const quiet = !rings && (had?.quiet ?? true);
    if (await this.deps.mandate(DOWN_SENDER, u, ITEM, title, quiet)) out[u.id] = { title, quiet, keys: down.map(([key]) => key) };
  }
}
