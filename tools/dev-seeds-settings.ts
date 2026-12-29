// propose_setting cards (#3111), apart from tools/dev-seeds.ts, which lists them as `setting-cards`.
import type { SettingCard } from '../src/setting-cards.ts';
import { hex, minion, route, type SeedCtx } from './dev-seeds.ts';

export const settingCardsSeed = {
  about: "a minion's pending propose_setting cards (#3111): one with a warning (go_from), one with a number (loop guard), one with a list (needs approval) and one that only links (your password)",
  seed(c: SeedCtx) {
    const t = minion(c, 'Speed up the small fixes', { note: 'asks for some settings' });
    const base = { project: { id: c.project.id, name: c.project.name }, scope: c.project.name };
    const rules = (part: string) => `#/p/${c.project.id}/approvals?show=${part}`;
    const cards: [string, SettingCard][] = [
      [
        'Change "Password"',
        { ...base, scope: 'Your own', key: 'password', label: 'Password', affects: 'Only the person whose it is.', why: 'The one you use here turned up in a leak list, so please change it.', page: `#/p/${c.project.id}/account?show=password`, link: 'It is a login or a key, so only the person enters it' },
      ],
      [
        'Change "Needs approval" to Bash(gh pr merge:*), Bash(tools/deploy.sh:*)',
        {
          ...base,
          key: 'approval_rules',
          label: 'Needs approval',
          affects: 'Which tool calls wait for a person to press Approve.',
          why: 'The deploy script should wait for one of you.',
          page: rules('needs-approval'),
          kind: 'list',
          was: ['Bash(gh pr merge:*)', 'Bash(rm -rf:*)'],
          value: ['Bash(gh pr merge:*)', 'Bash(tools/deploy.sh:*)'],
          warn: { '*': 'Minions stop asking before Bash(rm -rf:*).' },
        },
      ],
      [
        'Change "Loop guard: messages" to 12 messages',
        {
          ...base,
          key: 'msg_loop_limit',
          label: 'Loop guard: messages',
          affects: 'Minions that message each other.',
          why: 'Two minions building one feature kept being held after six short messages.',
          page: rules('loop-guard-messages'),
          kind: 'number',
          min: 3,
          max: 20,
          unit: 'messages',
          was: 6,
          value: 12,
          warn: { '*': 'Two minions can go back and forth for longer before a person is asked.' },
        },
      ],
      [
        'Change "A person\'s go" to High risk',
        {
          ...base,
          key: 'go_from',
          label: "A person's go",
          affects: 'Which changes wait for a member before they ship.',
          why: 'Nine of the last ten medium changes were approved within a minute, so waiting only slowed them down.',
          page: rules('persons-go'),
          kind: 'choice',
          options: [
            ['auto', 'By itself'],
            ['high', 'High risk'],
            ['medium', 'Medium and up'],
            ['all', 'Every change'],
            ['never', 'Never'],
          ],
          was: 'medium',
          value: 'high',
          warn: { high: 'Only high-risk changes wait for a person before they ship.', auto: 'High-risk changes ship without a person, except the few kinds that always ask.', never: 'No change waits for a person before it ships.' },
        },
      ],
    ];
    let last = 0;
    for (const [summary, setting] of cards) last = c.store.addEvent(t.id, 'plan', { id: hex(), status: 'pending', summary, plan: setting.why, setting, ...(setting.link ? { to: c.who } : {}) }).id;
    return route(c, t, last);
  },
};
