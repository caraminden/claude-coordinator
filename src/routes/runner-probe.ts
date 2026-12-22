// The runner_probe tool's route and its card's answer (#2608, src/runner-probe.ts): one allow-listed agy or codex check in
// the Claude container of the person this minion's running turn is for (never another's), with that person's Allow on a
// card the first time.
import { copyFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session } from '../auth.ts';
import { postCard } from '../ci-armed.ts';
import { appServerLimits } from '../codex-link.ts';
import { Containers } from '../containers.ts';
import { HttpError, json, readJson, type App, type Route } from '../http.ts';
import { probeAnswered, probeArgs, runProbe, type ProbeRunner } from '../runner-probe.ts';
import type { TurnState } from '../runner.ts';
import { turnKey } from '../turn-keys.ts';

const settings = (app: App) => ({ get: <T>(k: string) => app.store.getSetting<T>(k), set: (k: string, v: unknown) => app.store.setSetting(k, v), del: (k: string) => app.store.deleteSetting(k), now: Date.now });

/** src/codex-locked.ts and what it imports. */
export const LOCKED_FILES = ['codex-locked.ts', 'codex-lock.ts', 'json-lines.ts'];

export const runnerProbeRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/runner-probe',
    who: ['minion'],
    refuse: "Only the minion itself can check its own person's runner",
    async handler({ req, res, app, ticket }) {
      const { runner, check, model } = probeArgs(await readJson(req));
      if (ticket.kind !== 'ticket' || !app.runner.isRunning(ticket.id)) throw new HttpError(409, "Only a running minion turn checks its person's runner");
      // Whose turn it is comes from the server's own record of the running turn, never from the call.
      const uid = app.store.getSetting<TurnState>(turnKey(ticket.id))?.person ?? null;
      const person = uid === null ? null : app.store.getUser(uid);
      if (!person) throw new HttpError(409, "This turn runs for nobody's own login, so there is no person's container to check");
      const containers = new Containers();
      const { claude } = app;
      const deps = {
        ...settings(app),
        container: (u: number) => (claude.volumeHome(u) ? claude.name(u) : null),
        ensure: (u: number) => claude.ensure(u),
        exec: (name: string, argv: string[], opts: { timeout: number }) => containers.exec(name, argv, opts),
        codexLocked: async (u: number, name: string, argv: string[], opts: { timeout: number }) => {
          // Their turns folder is mounted in their container at the same path.
          await mkdir(claude.turnsDir(u), { recursive: true });
          const dir = await mkdtemp(join(claude.turnsDir(u), 'codex-probe-'));
          try {
            for (const f of LOCKED_FILES) await copyFile(join(import.meta.dirname, '..', f), join(dir, f));
            return await containers.exec(name, ['node', join(dir, LOCKED_FILES[0]), ...argv], opts);
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        },
        limits: (argv: string[]) => appServerLimits(argv),
        ask: (card: Parameters<typeof postCard>[2]) => postCard(app, ticket, card).href,
      };
      return json(res, 200, await runProbe(deps, person, `#${ticket.number}`, runner, check, model));
    },
  },
];

/** A pick on a runner_probe card: kept as an Allow only when its own person made it; anyone else's is noted. */
export function probeCardAnswered(app: App, ticketId: number, probe: { uid: number; runner: ProbeRunner; plan?: boolean }, session: Session, pick: string | undefined) {
  const other = probeAnswered(settings(app), probe, { uid: session.uid ?? null, name: session.name }, pick);
  if (other) app.runner.emit(ticketId, 'note', { text: other });
}
