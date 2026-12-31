// Why each PC's machine agent lost its connection (#3150): the count behind "keeps reconnecting" (friends' PCs F2) with a
// reason beside each, so the alert says what is wrong. Two sources: what the server saw as the connection ended, and what
// the agent says as it dials in again (when its program started, and the error that ended its last connection).

/** What the server saw end it; `closed`: the stream closed from the other side or on the way. */
export type EndSeen = 'closed' | 'silent' | 'redialled' | 'backlog' | 'copy' | 'removed';
const SEEN: Record<EndSeen, string> = {
  closed: 'the connection closed',
  silent: 'nothing was heard from it for over a minute',
  redialled: 'it connected again while its last connection still looked open',
  backlog: 'it stopped reading what Citadel sent',
  copy: 'another copy of the agent was kept instead',
  removed: 'Citadel disconnected it',
};

export interface Drop {
  /** When it was back. */
  at: number;
  /** When the server saw it end. */
  ended: number;
  why: string;
  /** Its program started anew, rather than the same one dialling again; null: an agent from before doesn't say. */
  restarted: boolean | null;
  /** Tool connections open through it, which ended with it: turns', not Citadel's own checks. */
  cut: number;
}
/** The drops since a time, and whether a CI runner on the same PC held its own connection through them or came back since, for whatever reason; null: it has none. */
export interface Drops {
  list: Drop[];
  runner: 'held' | 'back' | null;
}

interface Link {
  started: number | null;
  end: { at: number; seen: EndSeen; cut: number; updating: boolean } | null;
  drops: Drop[];
}

/** How long after a drop the server can notice it: a silent agent is missed for just over a minute. */
const NOTICED_LATE_MS = 90_000;

export class AgentLinks {
  private links = new Map<number, Link>();

  /** Its connection ended. */
  ended(id: number, seen: EndSeen, cut: number, updating: boolean, at = Date.now()) {
    const l = this.links.get(id);
    if (l) l.end = { at, seen, cut, updating };
  }

  /** It connected: a drop since its last, or null for its first since this server started. */
  connected(id: number, said: { started?: number; why?: string }, at = Date.now()): Drop | null {
    const started = said.started || null;
    const l = this.links.get(id);
    if (!l) {
      this.links.set(id, { started, end: null, drops: [] });
      return null;
    }
    const restarted = started && l.started ? started !== l.started : null;
    const saw = SEEN[l.end?.seen ?? 'closed'];
    const why = l.end?.updating && restarted !== false ? 'it updated itself' : restarted ? `its program started again (Citadel saw: ${saw})` : said.why ? `the agent said “${said.why}” (Citadel saw: ${saw})` : saw;
    const drop: Drop = { at, ended: l.end?.at ?? at, why, restarted, cut: l.end?.cut ?? 0 };
    l.drops = [...l.drops.slice(-49), drop];
    Object.assign(l, { started, end: null });
    return drop;
  }

  /** It was removed: ids are reused, and a new PC given this one starts with no drops. */
  forget(id: number) {
    this.links.delete(id);
  }

  /** `runners`: the CI runners connected on that PC. */
  since(id: number, from: number, runners: { since: number }[] = []): Drops {
    const list = (this.links.get(id)?.drops ?? []).filter((d) => d.at >= from);
    const first = Math.min(...list.map((d) => d.ended));
    return { list, runner: !list.length || !runners.length ? null : runners.some((r) => r.since < first - NOTICED_LATE_MS) ? 'held' : 'back' };
  }
}
