// "Show me where" links (#1122): the parts of Citadel people ask about, each a name that sits on its element as
// data-part, a plain-words label, and the page it lives on. A link is the page's address plus ?show=<name>: the page
// opens, scrolls the part into view and outlines it (public/show-part.js). test/show-parts.test.ts checks every name
// here is still on an element in public/, so a rename can't silently break links. Agents look names up with the
// `citadel-where` command on every turn's PATH (tools/citadel-where), which runs this file.
//
// Plain data and node built-ins only: turn-launch.ts pins a copy of this file beside the turn's tools.

/**
 * `page` follows #/p/<scheme>: '' is the Taskmaster's chat, '/t/{minion}' a minion's chat, '/machines/{machine}' one
 * computer on the Machines page (its part's name takes the computer's too: a computer and a VM in it show at once), else a settings page.
 */
export type Part = { name: string; label: string; page: string; where: string; words?: string };

const CHAT = '';
const MINION = '/t/{minion}';
const RULES = '/approvals';
const MACHINE = '/machines/{machine}';

export const PARTS: Part[] = [
  // Any chat
  { name: 'message-box', label: 'The message box', page: CHAT, where: 'the bottom of every chat', words: 'composer type write send' },
  { name: 'attach', label: 'Attach images or files', page: CHAT, where: 'beside the message box', words: 'upload picture image file paperclip' },
  { name: 'point-at', label: 'Point at something', page: CHAT, where: 'the 🎯 beside Attach (Alt+Shift+P on any page; on a phone also the Overview drawer)', words: 'pick report this screenshot target point crop' },
  { name: 'more-ways-to-send', label: 'More ways to send', page: CHAT, where: 'the arrow beside Send', words: 'send menu later queue' },
  { name: 'usage-meter', label: 'The usage meter', page: CHAT, where: 'the top bar', words: 'usage limit spend weekly bar' },
  { name: 'minion-list', label: 'The minions list', page: CHAT, where: 'the Minions panel on the left', words: 'minions threads sidebar list' },
  { name: 'minions-tab', label: 'The Minions tab', page: CHAT, where: 'the top of the left panel', words: 'minions panel tab' },
  { name: 'orders-tab', label: 'The Orders tab', page: CHAT, where: 'beside the Minions tab', words: 'orders instructions rules skills memory properties schedules' },
  // A minion's chat
  { name: 'model-picker', label: "A minion's model", page: MINION, where: "beside Send in the minion's chat (the gear on a phone)", words: 'model opus sonnet fable haiku picker' },
  { name: 'effort-picker', label: "A minion's effort", page: MINION, where: "beside Send in the minion's chat (the gear on a phone)", words: 'effort thinking low medium high picker' },
  { name: 'ask-on-the-side', label: 'Ask on the side', page: MINION, where: "beside Send in a minion's chat", words: 'aside btw side question' },
  { name: 'minion-menu', label: "A minion's More menu", page: MINION, where: "the line of buttons under a minion's title (the ⋯ on a phone)", words: 'more menu stop dismiss reopen close leave' },
  { name: 'runs-on', label: 'Where a minion runs', page: MINION, where: "the line under a minion's title (behind ⋯ on a phone)", words: 'runs on where it run which computer machine pc perigee turns set' },
  { name: 'minion-note', label: "A minion's note", page: MINION, where: "the top of a minion's chat", words: 'note people only' },
  { name: 'pin-minion', label: 'Pin a minion', page: MINION, where: "the top of a minion's chat", words: 'pin top list' },
  // Orders → Minion rules
  { name: 'fast-mode', label: 'Fast mode', page: RULES, where: 'Orders → Minion rules → Shipping', words: 'fast ship now test behind land' },
  { name: 'how-changes-ship', label: 'How a change ships', page: RULES, where: 'Orders → Minion rules → Shipping', words: 'ship land pull request pr merge path' },
  { name: 'persons-go', label: "A person's go", page: RULES, where: 'Orders → Minion rules → Shipping', words: 'go approval high risk ship' },
  { name: 'try-it-first', label: 'Try it first', page: RULES, where: 'Orders → Minion rules → Shipping', words: 'preview try first' },
  { name: 'needs-approval', label: 'Needs approval', page: RULES, where: 'Orders → Minion rules → Approvals', words: 'approve deny permission tool calls' },
  { name: 'taskmaster-allows', label: 'Taskmaster runs without asking', page: RULES, where: 'Orders → Minion rules → Approvals', words: 'allow always taskmaster approve permission commands' },
  { name: 'default-effort', label: 'Default effort', page: RULES, where: 'Orders → Minion rules → Minions', words: 'effort default' },
  { name: 'list-groups', label: 'List groups', page: RULES, where: 'Orders → Minion rules → Minions', words: 'groups list sidebar sort move' },
  { name: 'plugins', label: 'Plugins', page: RULES, where: 'Orders → Minion rules → Plugins', words: 'plugins folders devtools' },
  { name: 'screenshots', label: 'Screenshot widths', page: RULES, where: 'Orders → Minion rules → Checks', words: 'screenshots widths shots' },
  { name: 'ci-alerts', label: 'CI alerts', page: RULES, where: 'Orders → Minion rules → CI', words: 'ci alerts red tests' },
  { name: 'fable-in-scheme', label: 'Fable in this scheme', page: RULES, where: 'Orders → Minion rules → Minions', words: 'fable model allow' },
  { name: 'plots', label: 'Plots', page: RULES, where: 'Orders → Minion rules → Shipping', words: 'plots builds suggest' },
  { name: 'grill', label: 'Grill before code', page: RULES, where: 'Orders → Minion rules → Minions', words: 'grill questions cards design' },
  { name: 'small-bugs', label: 'Small bugs', page: RULES, where: 'Orders → Minion rules → Minions', words: 'small bugs start ask fix' },
  { name: 'loop-guard-messages', label: 'Loop guard: messages', page: RULES, where: 'Orders → Minion rules → Messages', words: 'loop guard messages limit' },
  { name: 'loop-guard-window', label: 'Loop guard: window', page: RULES, where: 'Orders → Minion rules → Messages', words: 'loop guard window minutes' },
  { name: 'never-hold', label: 'Never hold', page: RULES, where: 'Orders → Minion rules → Messages', words: 'held mail wake never hold' },
  { name: 'github-runners', label: "GitHub's own runners", page: RULES, where: 'Orders → Minion rules → Shipping', words: 'github runners actions minutes' },
  { name: 'machine-needs', label: 'Machine needs', page: RULES, where: 'Orders → Minion rules → Minions', words: 'machine needs commands windows' },
  { name: 'auto-deploy', label: 'Auto-deploy', page: RULES, where: 'Orders → Minion rules → Shipping', words: 'auto deploy release live' },
  // The CI page (#2330)
  { name: 'ci-runners', label: 'CI runners and what they run', page: '/ci', where: 'the CI chip beside Releases, then Overview → Runners and what they run', words: 'ci runners busy idle jobs running now working pool machine desktop' },
  { name: 'ci-queue', label: 'CI jobs waiting and held runs', page: '/ci', where: 'the CI chip beside Releases, then Overview → Waiting to run', words: 'ci queue queued pending held waiting jobs runs concurrency behind' },
  // One computer's jobs on the Machines page (#3107): a row each, its scheme chips inside. The words before -{machine} are src/machine-roles.ts's ROLES.
  { name: 'tools-{machine}', label: 'Tools and folders', page: MACHINE, where: 'Settings → Machines → the computer', words: 'job chip lend scheme' },
  { name: 'screen-{machine}', label: 'Windows screen', page: MACHINE, where: 'Settings → Machines → the computer', words: 'job chip lend scheme' },
  { name: 'ci-{machine}', label: 'CI runners', page: MACHINE, where: 'Settings → Machines → the computer', words: 'job chip lend scheme' },
  { name: 'turns-{machine}', label: 'Minion turns', page: MACHINE, where: 'Settings → Machines → the computer', words: 'job lend worker' },
  { name: 'gpu-{machine}', label: 'GPU jobs', page: MACHINE, where: 'Settings → Machines → the computer', words: 'job chip lend scheme graphics card' },
  { name: 'builds-{machine}', label: 'Builds', page: MACHINE, where: 'Settings → Machines → the computer', words: 'job chip lend scheme' },
  // Instructions
  { name: 'scheme-instructions', label: 'Scheme instructions', page: '/instructions', where: 'Orders → Instructions', words: 'instructions scheme rules prompt' },
  { name: 'my-instructions', label: 'My instructions', page: '/my-instructions', where: 'Settings → My instructions', words: 'my own personal instructions' },
  { name: 'citadel-wide-instructions', label: 'Citadel-wide instructions', page: '/app-instructions', where: 'Settings → Citadel-wide (admins)', words: 'citadel wide global instructions' },
  // Settings
  { name: 'claude-login', label: 'Claude', page: '/account', where: 'Settings → Your account → Claude', words: 'claude login link subscription account expired relink sign in again' },
  { name: 'github-login', label: 'Your GitHub login', page: '/account', where: 'Settings → Your account', words: 'github login account' },
  { name: 'secrets', label: 'Secrets', page: '/account', where: 'Settings → Your account', words: 'secrets keys passwords api' },
  { name: 'password', label: 'Change your password', page: '/account', where: 'Settings → Your account', words: 'password change sign in' },
  { name: 'notify-this-device', label: 'Notifications on this device', page: '/notifications', where: 'Settings → Notifications', words: 'notifications push notify bell' },
  { name: 'fable-cap', label: 'Weekly Fable cap', page: '/usage', where: 'Settings → Usage', words: 'fable cap weekly limit' },
  { name: 'outside-spend-cap', label: 'Monthly cap for outside APIs', page: '/usage', where: 'Settings → Usage', words: 'outside spend cap dollars month budget' },
  { name: 'cloud-sessions', label: 'Cloud sessions', page: '/app-instructions', where: 'Settings → Citadel-wide (admins)', words: 'cloud sessions' },
  { name: 'cloud-helpers', label: 'Cloud helpers', page: '/app-instructions', where: 'Settings → Citadel-wide (admins)', words: 'cloud helpers' },
  { name: 'sched-outside', label: "Scheduler: GitHub's runners and cloud sessions", page: '/app-instructions', where: 'Settings → Citadel-wide (admins)', words: 'scheduler github cloud' },
  { name: 'sched-perigee', label: 'Perigee in the scheduler', page: '/app-instructions', where: 'Settings → Citadel-wide (admins)', words: 'scheduler perigee heavy' },
  { name: 'github-owner', label: 'GitHub owner for new schemes', page: '/app-instructions', where: 'Settings → Citadel-wide (admins)', words: 'github owner repo new schemes' },
  { name: 'avatars', label: 'Speaker avatars in chat', page: '/account', where: 'Settings → Your account', words: 'avatars pictures speakers' },
  { name: 'hide-scheme', label: 'Hide this scheme', page: '/members', where: 'Settings → Members', words: 'hide scheme mute' },
  { name: 'live-card', label: 'What went live', page: '/members', where: 'Settings → Members → Just for you', words: 'what went live card deployments got it switch off on' },
  { name: 'codex-login', label: 'Codex', page: '/account', where: 'Settings → Your account', words: 'codex login openai chatgpt ceiling' },
  { name: 'gemini-login', label: 'Gemini', page: '/account', where: 'Settings → Your account', words: 'gemini login google ceiling' },
  { name: 'openrouter-login', label: 'OpenRouter', page: '/account', where: 'Settings → Your account', words: 'openrouter key apps' },
  { name: 'replay-chats', label: 'App chats for replay tests', page: '/account', where: 'Settings → Your account', words: 'replay chats keep turns apps' },
  { name: 'repo-setup', label: "How this scheme's repo is set up", page: '/instructions', where: 'Orders → Instructions', words: 'repo setup github url' },
  { name: 'scheme-name', label: 'Scheme name', page: '/instructions', where: 'the top of the left column', words: 'scheme name rename' },
  { name: 'ci-tools', label: 'Tools its Windows jobs need', page: '/ci', where: 'the CI chip beside Releases, then Overview → Tools its Windows jobs need', words: 'ci tools install' },
  { name: 'invite-someone', label: 'Invite someone', page: '/people', where: 'Settings → People (admins)', words: 'invite person people add' },
];

/** The link that shows `part`, as a route in the chat: in scheme `scheme`, on minion `minion`'s chat or computer `machine` where the part is in one (none without it). */
export function partLink(part: Part, scheme: number | string, minion?: number | string | null, machine?: string | null): string | null {
  if (part.page === MACHINE) return machine ? `#/p/${scheme}/machines/${machine}?show=${part.name.replace('{machine}', machine)}` : null;
  if (part.page === MINION && !minion) return null;
  return `#/p/${scheme}${part.page === MINION ? `/t/${minion}` : part.page}?show=${part.name}`;
}

// The words of a question ("where is the fast mode?") that name no part.
const STOP = new Set([
  'where',
  'is',
  'are',
  'the',
  'a',
  'an',
  'my',
  'i',
  'can',
  'do',
  'how',
  'to',
  'find',
  'it',
  'its',
  'out',
  'point',
  'me',
  'show',
  'of',
  'in',
  'on',
  'for',
  'button',
  'setting',
  'settings',
  'change',
  'turn',
  'set',
  'them',
  'they',
  'this',
  'that',
  'what',
  'which',
  'with',
  'from',
  'at',
  'you',
  'your',
  'we',
  'our',
  'there',
  'see',
  'get',
  'go',
  'thing',
  'option',
]);

/** The parts that match `query`, best first: every word must hit the name, label, where or words, so a stray word finds nothing rather than the wrong part. */
export function findParts(query: string): Part[] {
  const words = (query.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w));
  if (!words.length) return PARTS;
  const scored = PARTS.map((p) => {
    const hay = `${p.name.replace(/-/g, ' ')} ${p.label} ${p.where} ${p.words ?? ''}`.toLowerCase();
    const hits = words.filter((w) => hay.includes(w));
    const inName = words.filter((w) => p.name.includes(w) || p.label.toLowerCase().includes(w)).length;
    return { p, score: hits.length === words.length ? hits.length * 2 + inName : 0 };
  });
  const best = Math.max(...scored.map((s) => s.score));
  return best ? scored.filter((s) => s.score === best).map((s) => s.p) : [];
}

/** The link to one job (src/machine-roles.ts Role) on computer `machine`, open and outlined. */
export const jobLink = (scheme: number | string, machine: string, role: string): string => partLink(PARTS.find((p) => p.name === `${role}-{machine}`)!, scheme, null, machine)!;

/** `findParts`, or one computer's job when the words end "on <computer>": "GPU jobs on cara-desktop". */
export function findSpots(query: string): { parts: Part[]; machine: string | null } {
  const m = /^(.+) on ([a-z0-9-]{1,30})\??$/i.exec(query.trim());
  const jobs = m ? findParts(m[1]).filter((p) => p.page === MACHINE) : [];
  return jobs.length === 1 ? { parts: jobs, machine: m![2].toLowerCase() } : { parts: findParts(query), machine: null };
}

/** The scheme (and minion, by its own number unknown here: its internal id) a turn runs in, from its working folder. */
export function turnPlace(cwd: string): { scheme: string | null; ticketId: string | null } {
  return { scheme: /\/projects\/(\d+)(?:\/|$)/.exec(cwd)?.[1] ?? null, ticketId: /\/tickets\/(\d+)(?:\/|$)/.exec(cwd)?.[1] ?? null };
}

const USAGE = `citadel-where [--scheme N] [--minion N] [--machine NAME] [--all] <words>
Prints a markdown link that opens Citadel's page and outlines the part people asked about ("where is fast mode?").
  --scheme N  the scheme's id (default: from this turn's folder)
  --minion N  the minion's number, for parts in a minion's chat (default: this minion)
  --machine NAME  the computer, for a job's row on the Machines page (or name it in the words: GPU jobs on my-pc)
  --all       every named part`;

function main(argv: string[]): number {
  let scheme: string | null = null,
    minion: string | null = null,
    machine: string | null = null,
    all = false;
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return (void console.log(USAGE), 0);
    if (a === '--all') all = true;
    else if (a === '--machine') {
      machine = argv[++i] ?? '';
      if (!/^[a-z0-9-]{1,30}$/.test(machine)) return (void console.error(`--machine takes a computer's name\n${USAGE}`), 2);
    } else if (a === '--scheme' || a === '--minion') {
      const v = argv[++i];
      if (!/^\d+$/.test(v ?? '')) return (void console.error(`${a} takes a number\n${USAGE}`), 2);
      if (a === '--scheme') scheme = v;
      else minion = v;
    } else words.push(a);
  }
  if (!all && !words.length) return (void console.error(USAGE), 2);
  const place = turnPlace(process.cwd());
  scheme ??= place.scheme;
  const spots = findSpots(words.join(' '));
  const hits = all ? PARTS : spots.parts;
  machine ??= spots.machine;
  if (!hits.length) {
    console.log(`No named part matches "${words.join(' ')}". Try fewer words, or --all to see every one. Describe it in words instead.`);
    return 1;
  }
  for (const p of hits) {
    // A minion's chat: the number given, else this turn's own minion by its internal id (#/t/<id> opens it).
    const link = p.page === MINION && !minion && place.ticketId ? `#/t/${place.ticketId}?show=${p.name}` : partLink(p, scheme ?? '<scheme id>', minion, machine);
    console.log(link ? `[${p.label}](${link})  ${p.where}` : p.page === MACHINE ? `${p.label}: ${p.where}. Pass --machine NAME for a link (list_machines has the names).` : `${p.label}: ${p.where}. It's in a minion's chat: pass --minion N for a link.`);
  }
  if (!scheme) console.log('No scheme found from this folder: pass --scheme N.');
  return 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
