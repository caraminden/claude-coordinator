// A sealed minion's requests to a contraption (#2460), apart from tools/dev-seeds.ts, which lists it as `request-cards`:
// the slim request card in every state (an instant answer, waiting, under way, done, declined, cancelled), Needs you's
// request row and the rail's count.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requestCard } from '../src/app-requests.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { chat, hex, minion, pngOf, route, seedOwner, type SeedCtx } from './dev-seeds.ts';

export const requestCardsSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: "a sealed minion's requests to Peek Auras (#2460): waiting on you, under way, done with a clip and a still, declined, cancelled, and an instant answer; Needs you and the rail count the open ones",
  seed(c) {
    const uid = seedOwner(c);
    const name = 'peek-auras';
    if (!c.store.getContraption(name))
      c.store.createContraption({
        name,
        title: 'Peek Auras',
        icon: null,
        port: 1,
        home_scheme: c.project.id,
        open_paths: '["/"]',
        relay_paths: '[]',
        repo: null,
        branch: null,
        folder: null,
        default_model: null,
        turn_cap: null,
        identity_public: '',
        identity_private: '',
        key_hash: `peek-${hex()}`,
        keys_at: Date.now(),
      });
    c.store.setContraptionUser(c.store.getContraption(name)!.id, uid, true, uid);
    const t = minion(c, 'Heavy stun bar on the player', { state: 'parked', note: 'waiting on you: 1 clip in Peek Auras' });
    const w = chat(c, t, 10);
    w.asked('Find where the heavy stun bar draws on the player.');
    w.init();
    const login = c.store.getUser(uid)!.login;
    const shared = projectSharedDir(c.dataDir, c.project.id);
    const now = Date.now();
    let k = 0;
    const ask = (title: string, says: string, why: string, ago: number, move: (id: string) => void, instant = false) => {
      const id = `rq_${hex().padEnd(16, '0').slice(0, 16)}`;
      c.store.addAppRequest({ id, project_id: c.project.id, ticket_id: t.id, contraption: name, request: `r${++k}`, title, args: '{}', why, asked: uid, created_at: now - ago });
      if (!instant) c.store.setAppRequestWaiting(id, `/apps/${name}/#/requests/${id}`, says, null);
      move(id);
      w.put('request', requestCard(c.store, c.store.appRequest(id)!, instant));
    };
    const file = (id: string, n: string, data: Buffer) => {
      const rel = `inbox/${name}/${login}/request-${id}/${n}`;
      mkdirSync(join(shared, rel, '..'), { recursive: true });
      writeFileSync(join(shared, rel), data);
      return rel;
    };
    const still = pngOf(160, 120, [
      [0, 0, 160, 120, 0x2a2622],
      [20, 70, 120, 10, 0xe0457b],
      [20, 70, 70, 10, 0x7c4dff],
    ]);
    w.said("The docs don't say where PoE 2 draws the heavy stun bar, so I've asked Peek Auras for clips.");
    ask(
      'Captures',
      '',
      'The last capture, to see the HUD',
      30 * 60_000,
      (id) => {
        c.store.endAppRequest(id, 'answered', 'app', null, now - 30 * 60_000);
        c.store.setAppRequestFiles(id, JSON.stringify([file(id, 'hud.png', still)]));
      },
      true,
    );
    ask('Game clips', 'Record 3 clips on your PC: heavy stun on a boss, on a pack, and a full bar', 'So I can find where the heavy stun bar draws', 3 * 86_400_000, () => {});
    ask('Game clips', 'Record 3 clips of a heavy stun with a shield up', 'To see whether a shield changes the bar', 2 * 3_600_000, (id) => c.store.setAppRequestProgress(id, JSON.stringify({ line: '2 of 3 clips taken', done: 2, of: 3, at: new Date().toISOString() })));
    ask('Game clips', 'Record 1 clip of a heavy stun', 'To check the bar sits above the life globe', 5 * 3_600_000, (id) => {
      c.store.endAppRequest(id, 'answered', `app:${login}`, 'Took two tries', now - 4 * 3_600_000);
      c.store.setAppRequestFiles(id, JSON.stringify([file(id, 'heavy-stun.peekclip', Buffer.alloc(3000)), file(id, 'bar.png', still)]));
    });
    ask('Game clips', 'Record 1 clip with a warcry', 'To see if a warcry fills the bar faster', 6 * 3_600_000, (id) => c.store.endAppRequest(id, 'declined', `app:${login}`, 'No warcry on this character yet', now - 5 * 3_600_000));
    ask('Game clips', 'Record 1 clip on a minion build', 'A minion build may draw it elsewhere', 7 * 3_600_000, (id) => c.store.endAppRequest(id, 'cancelled', 'minion', null, now - 6 * 3_600_000));
    w.said("Sealed until the clips come: Peek Auras' card above has the link.");
    return route(c, t);
  },
};
