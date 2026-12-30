// The deployments of every scheme, saved as the Releases page reads them (#3104, ADR 0077), for the card src/gone-live.ts
// makes of them. It starts nothing and tells nobody but the open pages.
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './db.ts';
import { OWN, SINCE, type Outcome, type Row } from './gone-live.ts';
import { landedOn, shipsOnTarget } from './release-readers.ts';
import type { TargetFinder } from './release-targets.ts';
import { landedIn, type Release, type SchemeReleases, type Target } from './releases.ts';

/** How far back a scheme with no targets of its own looks for finished ships it hasn't counted. */
const WEEK = 7 * 24 * 3600_000;

export interface GoneLiveWatchDeps {
  store: Store;
  finder: Pick<TargetFinder, 'list'>;
  broadcast(msg: object): void;
  now?(): number;
}

export class GoneLiveWatch {
  private d: GoneLiveWatchDeps;
  private db: DatabaseSync;
  /** Deployments known to be saved, so a poll every 2 s asks the database only about new ones. */
  private saved = new Set<string>();
  private told = new Map<number, string>();
  /** Schemes with a row since the last look: told even on a new server's first read, which is what follows Citadel's own deployment. */
  private fresh = new Set<number>();
  private chain: Promise<void> = Promise.resolve();
  private busy = false;
  private since: number;

  constructor(d: GoneLiveWatchDeps) {
    this.d = d;
    this.db = d.store.db;
    this.since = d.store.getSetting<number>(SINCE) ?? this.now();
    d.store.setSetting(SINCE, this.since);
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** The Releases page was read: save what went live or failed since. One read at a time; the next poll sees what this one skipped. */
  read(views: SchemeReleases[]): Promise<void> {
    if (this.busy) return this.chain;
    this.busy = true;
    this.chain = this.save(views)
      .catch((err) => console.error('Saving what went live failed:', err))
      .finally(() => (this.busy = false));
    return this.chain;
  }

  private async save(views: SchemeReleases[]) {
    for (const s of views) {
      for (const { target, current, recent } of s.targets) {
        const seen = [current, ...recent].filter((r): r is Release => !!r?.version && !r.failure);
        const when = (r: Release) => r.live ?? (r.started == null ? 0 : r.started + Object.values(r.stages).reduce((a, b) => a + b, 0) * 1000);
        for (const r of seen.sort((a, b) => when(a) - when(b))) {
          if (r.outcome === 'live' && r.live) await this.live(target, r);
          else if (/^(failed|rolled back)$/.test(r.outcome) && r.changes.length && target.kind !== OWN) {
            // An app whose old version didn't come back either: it failed after its restart, and wasn't rolled back.
            const back = !(target.kind === 'contraption' && r.outcome === 'failed' && 'restart' in r.stages);
            this.add(
              target,
              `${r.version}@${r.started}`,
              'failed',
              when(r),
              r.changes.map((c) => c.ticketId),
              { back },
            );
          }
        }
      }
      if (s.targets.some((t) => t.target.kind === 'main')) this.merged(s);
      const own = s.targets.find((t) => t.target.kind === OWN);
      if (own) this.ownFailures(own.target);
    }
    this.changed();
  }

  private async live(target: Target, r: Release) {
    if (this.has(target, r.version, 'live')) return;
    let tickets = r.changes.map((c) => c.ticketId);
    // Main as its own release lists few of a pull-request scheme's minions (a squashed one's branch isn't in it): merged() takes those, and this the ones in a build.
    if (target.kind === 'main') tickets = tickets.filter((id) => this.d.store.shipWords.of(id).some((w) => w.into_build));
    // A build a minion handed over as a file says no changes at all: that minion, and what shipped since the last file.
    else if (target.kind === 'file') tickets = this.inFile(target, r);
    // An app store's feed says only its commit: what landed since the last one.
    else if (!tickets.length && r.commit) tickets = await this.landedSince(target, r.commit);
    const id = this.add(target, r.version, 'live', r.live!, tickets, { commit: r.commit, link: target.link });
    if (id === null) return;
    // Whatever failed on this target before is fixed: the new version runs.
    for (const f of this.db.prepare("SELECT * FROM went_live f WHERE target = ? AND project_id = ? AND outcome = 'failed' AND at < ? AND NOT EXISTS (SELECT 1 FROM went_live x WHERE x.fixes = f.id)").all(target.id, target.projectId, r.live!) as Row[]) {
      this.add(target, f.version, 'fixed', r.live!, this.ticketsOf(f.id), { fixes: f.id });
    }
  }

  private async landedSince(target: Target, commit: string): Promise<number[]> {
    const { store, finder } = this.d;
    const last = this.db.prepare('SELECT "commit" AS sha FROM went_live WHERE project_id = ? AND target = ? AND "commit" IS NOT NULL ORDER BY id DESC LIMIT 1').get(target.projectId, target.id) as { sha: string } | undefined;
    const p = store.getProject(target.projectId);
    const all = finder.list();
    const t = all.find((x) => x.id === target.id && x.projectId === target.projectId);
    if (!last || last.sha === commit || !p?.repo_dir || !t) return [];
    const landed = await landedIn(store, p, last.sha, commit);
    return landed ? landedOn(landed, shipsOnTarget(t, all)).tickets.map((x) => x.id) : [];
  }

  // shortcut: by time, so a ship its build was made without still counts; exact once a file names its commit.
  private inFile(target: Target, r: Release): number[] {
    const last = this.db.prepare("SELECT max(at) AS at FROM went_live WHERE project_id = ? AND target = ? AND outcome = 'live'").get(target.projectId, target.id) as { at: number | null };
    const file = this.d.finder
      .list()
      .find((t) => t.id === target.id && t.projectId === target.projectId)
      ?.files?.find((f) => f.version === r.version);
    const ships = this.db.prepare('SELECT ticket_id AS id FROM ship_words WHERE project_id = ? AND finished_at > ? AND finished_at <= ? AND into_build IS NULL').all(target.projectId, Math.max(this.since, last.at ?? 0), r.live!) as { id: number }[];
    return [...(file ? [file.ticketId] : []), ...ships.map((x) => x.id)];
  }

  /** A scheme whose release is main itself: each finished ship is a deployment, known by its words. */
  private merged(s: SchemeReleases) {
    const { target } = s.targets.find((t) => t.target.kind === 'main')!;
    const rows = this.db.prepare('SELECT id, ticket_id, finished_at FROM ship_words WHERE project_id = ? AND finished_at >= ? AND into_build IS NULL ORDER BY finished_at').all(s.projectId, Math.max(this.since, this.now() - WEEK)) as { id: number; ticket_id: number; finished_at: number }[];
    for (const r of rows) this.add(target, `ship ${r.id}`, 'live', r.finished_at, [r.ticket_id], { link: target.link });
  }

  private ownFailures(target: Target) {
    for (const f of this.d.store.shipWords.failures(target.projectId)) {
      if (f.at < this.since) continue;
      const id = this.add(target, `failure ${f.id}`, 'failed', f.at, f.tickets, { back: f.back }, String(f.tickets.length));
      if (f.fixed_at && !this.has(target, `failure ${f.id}`, 'fixed')) this.add(target, `failure ${f.id}`, 'fixed', f.fixed_at, f.tickets, { fixes: id ?? this.idOf(target, `failure ${f.id}`, 'failed') });
    }
  }

  private idOf(t: Target, version: string, outcome: Outcome): number | null {
    return (this.db.prepare('SELECT id FROM went_live WHERE project_id = ? AND target = ? AND version = ? AND outcome = ?').get(t.projectId, t.id, version, outcome) as { id: number } | undefined)?.id ?? null;
  }

  private has(t: Target, version: string, outcome: Outcome): boolean {
    const key = `${t.projectId} ${t.id} ${version} ${outcome}`;
    if (!this.saved.has(key) && this.idOf(t, version, outcome) !== null) this.saved.add(key);
    return this.saved.has(key);
  }

  /** Save a deployment once; its new row's id, or null when it was there. `again` says more minions may have joined it since. */
  private add(t: Target, version: string, outcome: Outcome, at: number, tickets: number[], more: { back?: boolean; commit?: string | null; link?: string | null; fixes?: number | null } = {}, again = ''): number | null {
    const key = `${t.projectId} ${t.id} ${version} ${outcome} ${again}`;
    if (this.saved.has(key) || (!again && this.has(t, version, outcome))) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const known = this.idOf(t, version, outcome);
      const id =
        known ??
        Number(
          this.db
            .prepare('INSERT INTO went_live (project_id, target, name, kind, version, outcome, link, back, "commit", at, seen, fixes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(t.projectId, t.id, t.name, t.kind, version, outcome, more.link ?? null, Number(more.back ?? true), more.commit ?? null, at, this.now(), more.fixes ?? null).lastInsertRowid,
        );
      const put = this.db.prepare('INSERT OR IGNORE INTO went_live_changes (live_id, ticket_id) VALUES (?, ?)');
      for (const x of new Set(tickets)) put.run(id, x);
      this.db.exec('COMMIT');
      this.saved.add(key);
      this.fresh.add(t.projectId);
      return known === null ? id : null;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private ticketsOf(id: number): number[] {
    return (this.db.prepare('SELECT ticket_id AS id FROM went_live_changes WHERE live_id = ?').all(id) as { id: number }[]).map((r) => r.id);
  }

  /** Tell each scheme's pages whose card may read differently now: a new row, or words that were finished after theirs. */
  private changed() {
    const rows = this.db.prepare('SELECT project_id AS id, max(id) AS v FROM went_live GROUP BY project_id UNION ALL SELECT project_id, max(finished_at) FROM ship_words GROUP BY project_id').all() as { id: number; v: number | null }[];
    const now = new Map<number, string>();
    for (const r of rows) now.set(r.id, `${now.get(r.id) ?? ''} ${r.v}`);
    for (const [id, v] of now) {
      if (this.fresh.has(id) || (this.told.has(id) && this.told.get(id) !== v)) this.d.broadcast({ type: 'gone-live', projectId: id });
      this.told.set(id, v);
    }
    this.fresh.clear();
  }
}
