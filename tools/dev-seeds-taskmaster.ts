// Approval cards in a Taskmaster's chat (#2762), apart from tools/dev-seeds.ts, which lists them.
import { chat, hex, minion, route, taskmaster, type SeedCtx } from './dev-seeds.ts';
import { liveSeed } from './dev-seeds-live.ts';

const taskmasterCardSeed: { about: string; seed: (c: SeedCtx) => string } = {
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

/** Approval cards that say what and why (#3058), for every kind of call. */
const approvalCardSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: "a minion's approval cards (#3058): a Write, an Edit, a Bash, an MCP tool, one with no reason, one too long to show whole, a tripwire one and one from before the why was kept; and a note its Taskmaster wants to save",
  seed(c) {
    const memory = `/home/seeded/.claude/projects/-home-seeded-claude-coordinator-projects-${c.project.id}-repo/memory`;
    const note = {
      file_path: `${memory}/review-kit-paste-text.md`,
      content: '---\nname: review-kit-paste-text\ndescription: "The Codex and Gemini reviewers can\'t open the review files; paste their text into the brief"\nmetadata:\n  type: reference\n---\n\nThe reviewers can\'t open those files by path.\n**How to apply:** paste the text into review-brief.md, not the path.\n',
    };
    const why = "Two reviews this week ran without our extra rules, so I'm noting the fix for the next minion.";
    const tm = chat(c, taskmaster(c), 3);
    tm.asked('Why did the review skip our rules?');
    tm.put('approval', { id: hex(), tool: 'Write', input: note, always: null, why });
    const t = minion(c, 'Paste review rules into the brief');
    const w = chat(c, t, 12);
    w.asked('Make the reviewers read our extra rules.');
    w.init();
    const card = (tool: string, input: object, more: object = {}) => w.put('approval', { id: hex(), tool, input, ...more });
    const first = card('Write', note, { why });
    card('Edit', { file_path: '/srv/seeded/docs/review.md', old_string: 'Give each reviewer the path of the rules file.\nThen start it.', new_string: "Paste the rules file's text into the brief.\nThen start it.", replace_all: false }, { why: 'The guide still tells people to pass a path, which is what broke.' });
    card('Bash', { command: 'gh run rerun 4102 --failed --repo example/seeded', description: 'Rerun the one failed Linux job', timeout: 120000 }, { why: 'It died on a runner timeout, not on this change.' });
    card('mcp__github__create_issue', { owner: 'example', repo: 'seeded', title: 'Reviewers skip the extra rules', body: 'They get a path they cannot open.\n\nPaste the text instead.', labels: ['bug'] }, { why: 'The tool that starts the reviewers lives in another repo, so its owners need to know.' });
    card('WebFetch', { url: 'https://example.com/docs/reviewers', prompt: 'Which files can a reviewer open?' }, { why: null });
    card('Write', { truncated: JSON.stringify({ file_path: '/srv/seeded/docs/log.md', content: 'A line of the log.\n'.repeat(60) }).slice(0, 900) }, { why: 'The release needs its whole log in one place.' });
    card('Bash', { command: 'rm /srv/seeded/old.db', description: 'Delete the stale copy Cara named, to free its disk' }, { tripwire: { reason: 'It removes a file outside your own folders.' } });
    card('Write', note);
    return route(c, t, first);
  },
};

export const approvalSeeds = { 'went-live': liveSeed, 'taskmaster-card': taskmasterCardSeed, 'approval-card': approvalCardSeed };
