// Every setting an agent can ask a person to change (propose_setting, #3111; Cara, 2026-12-29: "a more generic system for
// minions/taskmasters to be able to ask for settings type changes"): its name as its page shows it, how to read it, and
// the page's own save, which Approve presses as the person approving. One with no save says why, and its card links to its spot.
// A new setting goes here, or in NOT_ASKED with why: test/settings-registry.test.ts fails until it does.
import type { App } from './http.ts';
import { HttpError } from './http.ts';
import type { Session } from './auth.ts';
import type { Project } from './db.ts';
import { GO_FROM, label as optionLabel, MERGE_RULES, SHIP_PATHS, TRY_FIRST } from '../public/shipping.js';
import { helpersOn } from './cloud-flakes.ts';
import { fableCapPct } from './costs.ts';
import { PERIGEE_SWITCH } from './heavy-book.ts';
import { checkNeeds, SCHEME_NEEDS, schemeSet } from './machine-needs.ts';
import { MSG_BOUNDS, MSG_DEFAULTS } from './msg-settings.ts';
import { schemePause } from './scheme-pause.ts';
import { outsideOn } from './sched-outside.ts';
import { GITHUB_OWNER, validOwner } from './scheme-repo.ts';
import { gateSettings, planSettings, SETTING_FIELDS } from './scheme-settings.ts';

export type Value = string | number | boolean | null | string[];
export type Save = { method: 'PATCH' | 'PUT'; path: string; body: Record<string, unknown> };
type Field = (typeof SETTING_FIELDS)[number];
type Where = { app: App; project: Project; target: string };

interface Common {
  key: string;
  /** Its name as its page shows it, with which part of that row after a colon where the row holds several. */
  label: string;
  scope: 'scheme' | 'citadel' | 'you';
  /** Its page (a route under #/p/<scheme>) and its spot there (src/show-parts.ts). */
  page: string;
  part?: string;
  /** Who feels a change: said on the card. */
  affects: string;
}
export interface ButtonSetting extends Common {
  kind: 'choice' | 'number' | 'list' | 'text';
  options?: [string | boolean, string][];
  min?: number;
  max?: number;
  unit?: string;
  /** What null reads as, where null is a value. */
  none?: string;
  /** Only an admin saves it on its page. */
  admin?: true;
  /** What `target` names, for a setting there is one of per thing. */
  targets?: { what: string; list(w: Pick<Where, 'app' | 'project'>): string[] };
  field?: Field;
  read(w: Where): Value;
  save(value: Value, w: Where): Save;
  /** A plain warning when going from one value to the other loosens a safety check. */
  loosens?(from: Value, to: Value): string | null;
  /** For one that is no scheme field: what its page would refuse this value with, checked before anyone sees the card. */
  check?: (v: Value) => string | null;
  /** Why this scheme's can't change at all, as its page greys it out. */
  locked?(project: Project): string | null;
}
export interface LinkSetting extends Common {
  /** Why it has no button. */
  link: string;
  /** Its value is a password, a key or a login: never named, asked for or shown. */
  secret?: true;
  /** What it is now, when that is a value to show. */
  now?: (project: Project) => string;
  /** The routes its page saves through. */
  routes: string[];
}
export type Setting = ButtonSetting | LinkSetting;
export const hasButton = (s: Setting): s is ButtonSetting => !('link' in s);

const HOME_SCHEME = 2; // public/schemes.js
const RULES = '/approvals';
const WIDE = '/app-instructions';
const ON_OFF: [boolean, string][] = [
  [true, 'On'],
  [false, 'Off'],
];
const EVERYONE = "Everyone in the scheme, and its minions' next turns.";

/** How a list is stored in its column. */
const SEP = { lines: '\n', comma: ',', json: 'json' } as const;

/** One of a scheme's own fields, saved by the PATCH every row of the Minion rules page sends. */
function field(key: Field, label: string, part: string, s: Partial<ButtonSetting> & Pick<ButtonSetting, 'kind' | 'affects'> & { sep?: keyof typeof SEP; fallback?: Value; send?: 'list' }): ButtonSetting {
  const { sep, fallback, send, ...rest } = s;
  const bool = s.options?.[0]?.[0] === true;
  return {
    key,
    label,
    scope: 'scheme',
    page: RULES,
    part,
    field: key,
    read: ({ project }) => {
      const v = new Map<string, unknown>(Object.entries(project)).get(key) ?? fallback ?? '';
      if (bool) return !!v;
      if (!sep) return v as Value;
      return sep === 'json'
        ? (JSON.parse(String(v || '[]')) as string[])
        : String(v)
            .split(SEP[sep])
            .map((x) => x.trim())
            .filter(Boolean);
    },
    save: (v, { project }) => ({ method: 'PATCH', path: `/api/projects/${project.id}`, body: { [key]: sep && send !== 'list' ? (v as string[]).join(SEP[sep]) : v } }),
    ...rest,
  };
}

/** Citadel's own switches, on the Citadel-wide page. */
const wide = (key: string, label: string, part: string, affects: string, read: ButtonSetting['read'], rest: Partial<ButtonSetting> = {}): ButtonSetting => ({
  key,
  label,
  scope: 'citadel',
  page: WIDE,
  part,
  kind: 'choice',
  options: ON_OFF,
  admin: true,
  affects,
  read,
  save: (v) => ({ method: 'PUT', path: '/api/app/settings', body: { [key]: v } }),
  ...rest,
});

const list = (v: Value) => (Array.isArray(v) ? v : []);
const gone = (from: Value, to: Value) => list(from).filter((x) => !list(to).includes(x));
/** The options from tightest to loosest: a move down the list loosens. */
const looser = (order: string[], say: (to: string) => string) => (from: Value, to: Value) => (order.indexOf(String(to)) > order.indexOf(String(from)) ? say(String(to)) : null);
const bigger = (say: string) => (from: Value, to: Value) => (from !== null && (to === null || Number(to) > Number(from)) ? say : null);

const BUTTONS: ButtonSetting[] = [
  // Minion rules → Shipping
  field('land_mode', 'Fast mode', 'fast-mode', {
    kind: 'choice',
    options: [
      ['fast', 'On'],
      ['off', 'Off'],
    ],
    fallback: 'off',
    affects: "Every change this scheme's minions ship.",
    loosens: (_, to) => (to === 'fast' ? 'A change goes live after a short check, and the full tests run behind it.' : null),
    locked: (p) => (p.id === HOME_SCHEME ? 'Citadel always ships on the full tests, so its switch is locked' : null),
  }),
  field('ship_path', 'How a change ships', 'how-changes-ship', {
    kind: 'choice',
    options: SHIP_PATHS as [string, string][],
    affects: "Every change this scheme's minions ship.",
    loosens: (from, to) => (from === 'pr-person' && to !== from ? 'Changes stop waiting for a person to merge them.' : null),
  }),
  field('go_from', "A person's go", 'persons-go', {
    kind: 'choice',
    options: ['auto', 'high', 'medium', 'all', 'never'].map((v) => [v, optionLabel(GO_FROM, v)] as [string, string]),
    affects: 'Which changes wait for a member before they ship.',
    loosens: looser(['all', 'medium', 'high', 'auto', 'never'], (to) =>
      to === 'never' ? 'No change waits for a person before it ships.' : to === 'auto' ? 'High-risk changes ship without a person, except the few kinds that always ask.' : `Only ${to === 'high' ? 'high-risk changes' : 'medium and high-risk changes'} wait for a person before they ship.`,
    ),
  }),
  field('try_first', 'Try it first', 'try-it-first', {
    kind: 'choice',
    options: TRY_FIRST as [string, string][],
    affects: 'Which changes wait for someone to try them.',
    loosens: looser(['features', 'ui', 'never'], (to) => (to === 'never' ? 'Nothing waits for a person to try it.' : 'Only UI changes wait for a person to try them.')),
  }),
  // Minion rules → Approvals and Plugins
  field('approval_rules', 'Needs approval', 'needs-approval', {
    kind: 'list',
    sep: 'lines',
    affects: 'Which tool calls wait for a person to press Approve.',
    loosens: (from, to) => (gone(from, to).length ? `Minions stop asking before ${gone(from, to).join(', ')}.` : null),
  }),
  field('plugin_dirs', 'Plugins: every minion', 'plugins', { kind: 'list', sep: 'lines', admin: true, affects: EVERYONE, loosens: (from, to) => (gone(to, from).length ? `Code in ${gone(to, from).join(', ')} runs in every minion's turns.` : null) }),
  field('optional_plugin_dirs', 'Plugins: minions may pick', 'plugins', {
    kind: 'list',
    sep: 'lines',
    admin: true,
    affects: 'Minions that pick one of these plugins.',
    loosens: (from, to) => (gone(to, from).length ? `Minions may load code from ${gone(to, from).join(', ')}.` : null),
  }),
  // Minion rules → Minions
  field('default_effort', 'Default effort', 'default-effort', {
    kind: 'choice',
    options: [
      ['', 'Claude default'],
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
    ],
    affects: 'Minions with no effort of their own.',
  }),
  field('fable_ok', 'Fable', 'fable-in-scheme', {
    kind: 'choice',
    options: [
      ['on', 'On'],
      ['off', 'Off'],
    ],
    fallback: 'on',
    affects: 'Minions and Grunts in this scheme.',
  }),
  field('builds', 'Plots', 'plots', {
    kind: 'choice',
    options: [
      ['suggest', 'Suggest'],
      ['off', 'Off'],
    ],
    fallback: 'suggest',
    affects: "This scheme's Taskmasters.",
  }),
  field('grill', 'Grill before code', 'grill', {
    kind: 'choice',
    options: [
      ['design', 'Features that need design'],
      ['all', 'Every feature'],
      ['never', 'Never'],
    ],
    fallback: 'design',
    affects: 'Feature minions, before they write code.',
  }),
  field('small_bugs', 'Small bugs', 'small-bugs', {
    kind: 'choice',
    options: [
      ['start', 'Start by themselves'],
      ['ask', 'Ask first'],
    ],
    fallback: 'ask',
    affects: "Small, low-risk bugs this scheme's minions find.",
    loosens: (_, to) => (to === 'start' ? 'Small bug fixes start and ship without asking anyone.' : null),
  }),
  field('list_groups', 'List groups', 'list-groups', { kind: 'list', sep: 'json', send: 'list', affects: "Everyone's minions list in this scheme." }),
  field('msg_loop_limit', 'Loop guard: messages', 'loop-guard-messages', {
    kind: 'number',
    min: MSG_BOUNDS.loopLimit[0],
    max: MSG_BOUNDS.loopLimit[1],
    unit: 'messages',
    fallback: MSG_DEFAULTS.loopLimit,
    affects: 'Minions that message each other.',
    loosens: bigger('Two minions can go back and forth for longer before a person is asked.'),
  }),
  field('msg_loop_min', 'Loop guard: window', 'loop-guard-window', {
    kind: 'number',
    min: MSG_BOUNDS.loopMin[0],
    max: MSG_BOUNDS.loopMin[1],
    unit: 'minutes',
    fallback: MSG_DEFAULTS.loopMin,
    affects: 'Minions that message each other.',
    loosens: (from, to) => (Number(to) < Number(from) ? 'The guard forgets sooner, so two minions can go back and forth for longer before a person is asked.' : null),
  }),
  field('msg_never_hold', 'Never hold', 'never-hold', { kind: 'list', sep: 'comma', send: 'list', affects: 'Which messages wake their reader at once.' }),
  // Minion rules → Checks and CI
  field('shot_widths', 'Screenshots: widths', 'screenshots', { kind: 'list', sep: 'comma', affects: 'The widths, in pixels, minions shoot UI changes at.' }),
  field('shot_themes', 'Screenshots: themes', 'screenshots', { kind: 'list', sep: 'comma', affects: 'The themes minions shoot UI changes in.' }),
  field('shots_required', 'Shots in the ready note', 'screenshots', { kind: 'choice', options: ON_OFF, affects: 'Minions that change a UI.' }),
  field('shot_note', 'Screenshot note', 'screenshots', { kind: 'text', affects: 'Minions that change a UI.' }),
  field('gh_runners', "GitHub's own runners", 'github-runners', {
    kind: 'choice',
    options: [
      ['ask', 'Ask first'],
      ['ok', 'OK'],
      ['never', 'Never'],
    ],
    fallback: 'ask',
    affects: "This scheme's CI.",
    loosens: (_, to) => (to === 'ok' ? 'Minions use them without asking, which costs Actions minutes on a private repo.' : null),
  }),
  field('ci_quiet', 'CI alerts: quiet workflows', 'ci-alerts', { kind: 'list', sep: 'lines', affects: 'The CI workflows that stay quiet when they go red.', loosens: (from, to) => (gone(to, from).length ? `Nobody is told when ${gone(to, from).join(', ')} goes red.` : null) }),
  field('ci_watch', 'CI alerts: watched workflows', 'ci-alerts', { kind: 'list', sep: 'lines', affects: 'The CI workflows that alert when they go red.', loosens: (from, to) => (gone(from, to).length ? `Nobody is told when ${gone(from, to).join(', ')} goes red.` : null) }),
  {
    key: 'machine_needs',
    label: 'Machine needs',
    scope: 'scheme',
    page: RULES,
    part: 'machine-needs',
    kind: 'list',
    affects: "Which machines this scheme's minions can run on.",
    read: ({ app, project }) => schemeSet(app.store, project.id),
    check: (v) => {
      const r = checkNeeds(v, SCHEME_NEEDS);
      return 'error' in r ? r.error : null;
    },
    save: (v, { project }) => ({ method: 'PUT', path: `/api/projects/${project.id}/machine-needs`, body: { needs: v } }),
  },
  {
    key: 'auto_deploy',
    label: 'Auto-deploy',
    scope: 'scheme',
    page: RULES,
    part: 'auto-deploy',
    kind: 'choice',
    options: ON_OFF,
    targets: { what: 'release target', list: ({ app, project }) => (app.releases.view((id) => id === project.id)[0]?.targets ?? []).flatMap((t) => ('deploy' in t && t.deploy ? [t.target.id] : [])) },
    affects: 'Everyone who uses what it deploys.',
    read: ({ app, project, target }) => app.autoDeploy.isOn(project.id, target),
    save: (v, { project, target }) => ({ method: 'PUT', path: '/api/releases/auto-deploy', body: { projectId: project.id, target, on: v } }),
    loosens: (_, to) => (to === true ? 'What reaches main goes live with nobody pressing Deploy.' : null),
  },
  {
    key: 'pause',
    label: 'Pause scheme',
    scope: 'scheme',
    page: '/pause',
    kind: 'choice',
    options: [
      [true, 'Paused'],
      [false, 'Running'],
    ],
    affects: "Everyone in the scheme: a pause holds its schedules and its minions' new turns.",
    read: ({ app, project }) => !!schemePause(app.store, project.id),
    save: (v, { project }) => ({ method: 'PUT', path: `/api/projects/${project.id}/pause`, body: { paused: v } }),
  },
  {
    key: 'outside_spend_cap',
    label: 'Monthly cap in dollars',
    scope: 'scheme',
    page: '/usage',
    part: 'outside-spend-cap',
    kind: 'number',
    min: 1,
    max: 1_000_000,
    unit: 'dollars a month',
    none: 'No cap',
    affects: 'When the scheme is warned about what outside services cost. Nothing stops at it.',
    read: ({ app, project }) => app.outsideSpend.month(project.id).cap_usd,
    save: (v, { project }) => ({ method: 'PUT', path: `/api/projects/${project.id}/spend`, body: { cap_usd: v } }),
    loosens: bigger('The scheme is warned about its spending later, or not at all.'),
  },
  // Citadel-wide
  wide('cloud_sessions', 'Cloud sessions', 'cloud-sessions', 'Minions in every scheme.', ({ app }) => app.runner.cloud.on()),
  wide('cloud_helpers', 'Cloud helpers', 'cloud-helpers', 'Minions in every scheme.', ({ app }) => helpersOn(app.store)),
  wide('sched_outside', "Scheduler: GitHub's runners and cloud sessions", 'sched-outside', 'Jobs from every scheme.', ({ app }) => outsideOn(app.store)),
  wide('sched_perigee', 'Perigee in the scheduler', 'sched-perigee', 'Heavy jobs from every scheme.', ({ app }) => app.store.getSetting<boolean>(PERIGEE_SWITCH) === true),
  wide('github_owner', 'GitHub owner for new schemes', 'github-owner', "Where new schemes' repos are made.", ({ app }) => app.store.getSetting<string>(GITHUB_OWNER) ?? '', { kind: 'text', options: undefined, check: (v) => (!v || validOwner(String(v)) ? null : 'GitHub owner must be an account or organisation name') }),
  {
    key: 'fable_cap',
    label: 'Weekly Fable cap',
    scope: 'citadel',
    page: '/usage',
    part: 'fable-cap',
    kind: 'number',
    min: 0,
    max: 100,
    unit: '% of the weekly plan',
    admin: true,
    affects: 'Fable in every scheme.',
    read: ({ app }) => fableCapPct(app.store),
    save: (v) => ({ method: 'PUT', path: '/api/costs/fable-cap', body: { pct: v } }),
  },
];

const LOGIN = 'It is a login or a key, so only its owner enters it';
const ACCESS = 'It decides who can get in or see what, so a person does it on its page';
const OWN = "It is one of the person's own settings";
const SECRET = { secret: true as const };
const link = (key: string, label: string, scope: Common['scope'], page: string, part: string | undefined, why: string, affects: string, routes: string[], rest: Pick<LinkSetting, 'secret' | 'now'> = {}): LinkSetting => ({ key, label, scope, page, ...(part ? { part } : {}), link: why, affects, routes, ...rest });

const LINKS: LinkSetting[] = [
  link('scheme_name', 'Name', 'scheme', '/instructions', 'scheme-name', 'It is renamed in place, at the top of the left column', 'Everyone in the scheme.', [], { now: (p) => p.name }),
  link('scheme_instructions', 'Scheme instructions', 'scheme', '/instructions', 'scheme-instructions', 'A long text is edited on its page, or by you with edit_instructions', EVERYONE, []),
  link('repo_url', "How this scheme's repo is set up", 'scheme', '/instructions', 'repo-setup', 'Pointing a scheme at another repo is checked by hand', EVERYONE, [], { now: (p) => p.repo_url || 'No repo' }),
  link('skills_off', 'Skills', 'scheme', '/skills', undefined, 'Each skill has its own switch on its page', EVERYONE, [], { now: (p) => (p.skills_off ? `Off: ${p.skills_off.split('\n').join(', ')}` : 'All on') }),
  link('ci_tools', 'Tools its Windows jobs need', 'scheme', '/ci', 'ci-tools', 'It is picked on the CI page, beside what each tool costs', "The scheme's CI.", ['PUT /api/projects/:project/ci-tools']),
  link('taskmaster_allows', 'Taskmaster runs without asking', 'scheme', RULES, 'taskmaster-allows', 'Its page takes back an approval, one command at a time', "The scheme's Taskmasters.", ['DELETE /api/projects/:project/taskmaster-allows']),
  link('schedules', 'Schedules', 'scheme', '/schedules', undefined, 'Each schedule is changed on its own page', "The scheme's scheduled minions.", ['PATCH /api/schedules/:schedule', 'DELETE /api/schedules/:schedule']),
  link('reviewers', 'Reviewers', 'scheme', '/reviews', undefined, 'Each reviewer is changed on its own page', "Reviews of the scheme's changes.", ['PATCH /api/projects/:project/reviews/:slug']),
  link('members', 'Members', 'scheme', '/members', undefined, ACCESS, 'Who can see the scheme.', ['DELETE /api/projects/:project/members/:person']),
  link('people', 'People', 'citadel', '/people', 'invite-someone', ACCESS, 'Who can sign in to Citadel.', ['PATCH /api/people/:person', 'DELETE /api/people/:person']),
  link('contraptions', 'Contraptions', 'citadel', '/contraptions', undefined, ACCESS, 'Everyone who uses the app.', ['PATCH /api/contraptions/:name', 'PUT /api/contraptions/:name/people/:person']),
  link('citadel_instructions', 'Citadel-wide instructions', 'citadel', WIDE, 'citadel-wide-instructions', 'A long text is edited on its page', 'Every minion in every scheme.', ['PUT /api/app/instructions']),
  link('machines', 'Machines', 'citadel', '/machines', undefined, 'What a computer lends has its own card: propose_machine_lend', 'Every scheme that uses the computer.', [
    'PATCH /api/machines/:machine',
    'DELETE /api/machines/:machine',
    'PATCH /api/machines/:machine/roles',
    'PATCH /api/machines/:machine/job-settings',
    'PATCH /api/machines/:machine/jobs-block',
    'DELETE /api/machines/:machine/job-kinds/:hash',
    'PUT /api/machines/:machine/screen-lock',
    'PUT /api/machines/:machine/screenshots',
    'PUT /api/machines/:machine/test-box',
    'PATCH /api/machines/:machine/folders/:name',
    'DELETE /api/machines/:machine/folders/:name',
    'PUT /api/machines/:machine/folders/:name/tasks/:task',
    'DELETE /api/machines/:machine/folders/:name/tasks/:task',
    'PUT /api/machines/:machine/programs/:program',
    'DELETE /api/machines/:machine/programs/:program',
    'PUT /api/machines/:machine/servers/:server',
    'DELETE /api/machines/:machine/servers/:server',
  ]),
  link('claude_login', 'Claude', 'you', '/account', 'claude-login', LOGIN, 'Their own turns.', ['DELETE /api/me/claude', 'PUT /api/me/claude/api', 'PATCH /api/me/claude/api', 'DELETE /api/me/claude/api', 'DELETE /api/machines/:machine/claude-signin'], SECRET),
  link('github_login', 'GitHub', 'you', '/account', 'github-login', LOGIN, 'What their minions can push to.', ['DELETE /api/me/github'], SECRET),
  link('codex_login', 'Codex', 'you', '/account', 'codex-login', LOGIN, 'Their own turns.', ['DELETE /api/me/codex', 'PUT /api/me/codex/switch'], SECRET),
  link('gemini_login', 'Gemini', 'you', '/account', 'gemini-login', LOGIN, 'Their own turns.', ['DELETE /api/me/gemini', 'PUT /api/me/gemini/switch'], SECRET),
  link('openrouter_login', 'OpenRouter', 'you', '/account', 'openrouter-login', LOGIN, 'The apps that use it for them.', ['DELETE /api/me/openrouter', 'PATCH /api/me/openrouter'], SECRET),
  link('secrets', 'Secrets', 'you', '/account', 'secrets', LOGIN, 'The minions and apps that use them.', ['PUT /api/secrets', 'DELETE /api/secrets'], SECRET),
  link('password', 'Password', 'you', '/account', 'password', LOGIN, 'Only the person whose it is.', ['PUT /api/me/password'], SECRET),
  link('avatars', 'Speaker avatars in chat', 'you', '/account', 'avatars', OWN, 'Only the person whose it is.', ['PUT /api/me/avatars', 'PUT /api/me/avatar', 'DELETE /api/me/avatar']),
  link('claude_ceiling', 'Usage ceiling: Claude', 'you', '/account', 'claude-login', OWN, 'Their own turns.', ['PUT /api/me/ai-use']),
  link('codex_ceiling', 'Usage ceiling: Codex', 'you', '/account', 'codex-login', OWN, 'Their own turns.', ['PUT /api/me/ai-use']),
  link('gemini_ceiling', 'Usage ceiling: Gemini', 'you', '/account', 'gemini-login', OWN, 'Their own turns.', ['PUT /api/me/ai-use']),
  link('replay_chats', 'App chats for replay tests', 'you', '/account', 'replay-chats', OWN, 'Which of their app chats may be kept.', ['PUT /api/me/replay']),
  link('my_instructions', 'My instructions', 'you', '/my-instructions', 'my-instructions', OWN, 'The minions they own.', ['PUT /api/projects/:project/my-instructions']),
  link('notifications', 'Notifications', 'you', '/notifications', 'notify-this-device', OWN, 'Only the person whose it is.', ['PUT /api/push/subscription', 'PATCH /api/push/subscription', 'DELETE /api/push/subscription']),
  link('hide_scheme', 'Hide this scheme', 'you', '/members', 'hide-scheme', OWN, 'Only the person whose it is.', ['PUT /api/projects/:project/hidden']),
  link('live_card', 'What went live', 'you', '/members', 'live-card', OWN, 'Only the person whose it is.', ['PUT /api/projects/:project/gone-live']),
];

export const SETTINGS: readonly Setting[] = [...BUTTONS, ...LINKS];

/** What the completeness test finds that is no setting to ask for, with why. A field of a scheme, a body key, or a route. */
export const NOT_ASKED: Record<string, string> = {
  onboarding: 'setup moves it along',
  onboarding_mode: 'setup moves it along',
  rules_review: "setup's own notice, cleared by its button",
  kit_sync_hold: 'no page shows it: the Taskmaster sets it for a scheme held back on purpose',
  msg_cold_min: 'nothing reads it since #1603',
  msg_hold_h: 'nothing reads it since #1603',
  'PUT /api/admin/db-warmer': 'no page shows it',
  'PUT /api/contraptions/mine/:name/hidden': 'done on the rail itself, by right-click and Hidden apps',
  'PUT /api/workers': 'a worker registers itself through it',
};

export const findSetting = (key: unknown): Setting | undefined => SETTINGS.find((s) => s.key === String(key ?? '').trim());

export const spotHref = (s: Setting, projectId: number) => `#/p/${projectId}${s.page}${s.part ? `?show=${s.part}` : ''}`;

/** A value as its page shows it. */
export function valueText(s: Pick<ButtonSetting, 'kind' | 'options' | 'unit' | 'none'>, v: Value): string {
  if (v === null) return s.none ?? 'None';
  if (Array.isArray(v)) return v.join(', ') || 'None';
  const picked = s.options?.find(([k]) => k === v)?.[1];
  if (picked !== undefined) return picked;
  if (s.kind === 'number') return `${v} ${s.unit ?? ''}`.trim();
  return String(v) || 'Empty';
}

/** The value an agent or a card sent, as the setting keeps it; a 400 names what it takes. */
export function parseValue(s: ButtonSetting, raw: unknown): Value {
  if (s.kind === 'choice') {
    const word = String(raw).trim().toLowerCase();
    const hit = s.options!.find(([v]) => v === raw) ?? s.options!.find(([v, l]) => String(v) === word || l.toLowerCase() === word);
    if (!hit || raw == null) throw new HttpError(400, `${s.label} is one of: ${s.options!.map(([v, l]) => `${JSON.stringify(v)} (${l})`).join(', ')}`);
    return hit[0];
  }
  if (s.kind === 'number') {
    if (raw === null && s.none) return null;
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    if (!Number.isFinite(n) || n < s.min! || n > s.max!) throw new HttpError(400, `${s.label} is a number from ${s.min} to ${s.max}${s.none ? `, or null for "${s.none}"` : ''}`);
    return n;
  }
  if (s.kind === 'list') {
    const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split('\n') : null;
    if (!items || items.length > 100 || items.some((x) => typeof x !== 'string' && typeof x !== 'number')) throw new HttpError(400, `${s.label} is the whole new list, an array of text`);
    return [...new Set(items.map((x) => String(x).trim()).filter(Boolean))];
  }
  if (typeof raw !== 'string' || raw.length > 10_000) throw new HttpError(400, `${s.label} is text`);
  return raw.trim();
}

export const same = (a: Value, b: Value) => JSON.stringify(a) === JSON.stringify(b);

/** What saving `value` really does, worked out by the save's own check with nothing written: the value as stored, and what else moves with it. */
export async function tryValue(s: ButtonSetting, value: Value, w: Where, session: Session): Promise<{ value: Value; also: string | null }> {
  if (!s.field) {
    const wrong = s.check?.(value);
    if (wrong) throw new HttpError(400, wrong);
    return { value, also: null };
  }
  // The person approving is checked when they approve; here only the value is.
  const plan = await planSettings(s.save(value, w).body, w.project, w.app.store, { ...session, admin: true }, null);
  gateSettings(w.project, plan.settings);
  const after = { ...w.project, ...plan.settings };
  const also: string[] = [];
  if (s.field !== 'go_from' && after.go_from !== w.project.go_from) also.push(`Also sets A person's go to "${optionLabel(GO_FROM, after.go_from)}".`);
  const merges = (rules: string | null | undefined) => MERGE_RULES.every((r) => (rules ?? '').split('\n').includes(r));
  if (s.field !== 'approval_rules' && merges(after.approval_rules) !== merges(w.project.approval_rules)) also.push(`Also turns "Merge a pull request" ${merges(after.approval_rules) ? 'on' : 'off'} under Needs approval.`);
  return { value: s.read({ ...w, project: after }), also: also.join(' ') || null };
}
