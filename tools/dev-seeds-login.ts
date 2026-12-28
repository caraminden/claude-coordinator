// A dev-copy state (tools/dev-seeds.ts): your server login's Claude sign-in expired (#3020).
import { loginWords } from '../src/login-notices.ts';
import { chat, hex, taskmaster, type SeedCtx } from './dev-seeds.ts';

const DAY = 86_400_000;

export const loginSeed = {
  about: "your server login's sign-in expired while account 2 works (#3020): the card in Needs you, and the Account page",
  seed(c: SeedCtx) {
    const me = c.store.findUser('name', c.who)!;
    const now = Date.now();
    // Marked from tomorrow, so the sign-in on the machine running the copy doesn't clear it.
    c.store.setSetting(`claude_accounts:${me.id}`, {
      accounts: [
        { n: 1, linkedAt: 1, expired: now + DAY },
        { n: 2, email: 'two@example.com', plan: 'max', linkedAt: 1, endsAt: now + 2 * DAY },
      ],
      inUse: 2,
    });
    const t = taskmaster(c);
    const notice = loginWords({ uid: me.id, n: 1, machine: null, label: "the server's own login", computer: 'perigee', command: { shell: 'fish', line: 'claude auth login' }, covered: true });
    chat(c, t, 1).put('question', { id: hex(), to: c.who, questions: [], notice });
    return `#/p/${c.project.id}`;
  },
};
