// Approval cards in a Taskmaster's chat (#2762), apart from tools/dev-seeds.ts, which lists them as `taskmaster-card`.
import { chat, hex, taskmaster, type SeedCtx } from './dev-seeds.ts';

export const taskmasterCardSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: "approval cards in Seeded's Taskmaster chat (#2762): one with Allow always, one without, one too long to run later, one allowed for good; and two kinds always allowed, for the Settings page's row",
  seed(c) {
    const t = taskmaster(c);
    const w = chat(c, t, 15);
    w.asked('The Linux job on the release run died again, get it going.');
    w.init();
    const card = (command: string, description: string, always: string | null) => {
      const id = hex();
      w.put('approval', { id, tool: 'Bash', input: { command, description }, always });
      return id;
    };
    const settled = card('gh workflow run nightly.yml --repo example/seeded', 'Start the nightly by hand, since its timer was skipped', 'gh workflow run');
    w.put('approval_result', { id: settled, state: 'allowed', by: c.who, always: 'gh workflow run' });
    card('for id in 4101 4102; do gh run view $id --json conclusion; done', 'See how both release runs ended', null);
    w.put('approval', { id: hex(), tool: 'Write', input: { truncated: '{"file_path":"/srv/seeded/notes.md","content":"A very long file' }, always: null });
    const e = w.put('approval', { id: hex(), tool: 'Bash', input: { command: 'gh run rerun 4102 --failed --repo example/seeded', description: 'The Linux job died on a runner timeout: rerun only what failed' }, always: 'gh run rerun' });
    w.done('The rerun and the check of both runs wait on the cards above.');
    c.store.setSetting(
      `taskmaster_allows:${c.project.id}`,
      ['gh workflow run', '/srv/seeded/tools/promote.sh'].map((kind, i) => ({ kind, by: c.who, at: Date.now() - i * 86_400_000 })),
    );
    return `#/p/${c.project.id}?e=${e}`;
  },
};
