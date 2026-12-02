// runner_probe (#2608, the Minions on Gemini retro's fix 3): one fixed agy or codex command run in the person's own
// Claude container, the one the minion's running turn is for, so a live fact (the CLI's version, its sign-in, its usage)
// needn't come from the person's hands. The tripwire still refuses a turn's own podman call into any person's container:
// only the server runs these, from this list, with no terminal and no input, as turns run. The first check of a runner
// asks that person on a card; their Allow is kept, per person and runner, until they take it back by deleting it.
import { stripAnsi } from './claude-link.ts';
import { HttpError } from './http.ts';

export const PROBE_RUNNERS = ['agy', 'codex'] as const;
export const PROBE_CHECKS = ['version', 'signin', 'usage', 'image'] as const;
export type ProbeRunner = (typeof PROBE_RUNNERS)[number];
export type ProbeCheck = (typeof PROBE_CHECKS)[number];

/** codex keeps its login in a file in the person's volume, as src/codex-link.ts signs them in. */
const CODEX_FILE_STORE = 'cli_auth_credentials_store="file"';

/** The whole allow-list: the argv each check runs in the container. image runs the image tool's own driver instead (src/mcp-media.ts), into the minion's files folder. */
export const PROBE_COMMANDS: Record<ProbeRunner, Record<Exclude<ProbeCheck, 'image' | 'usage'>, string[]> & { usage: string[] | 'app-server' }> = {
  agy: { version: ['agy', '--version'], signin: ['agy', 'models'], usage: ['agy', '-p', '/usage'] },
  // codex has no usage command: its app-server answers account/rateLimits/read (appServerLimits), as Settings reads it.
  codex: { version: ['codex', '--version'], signin: ['codex', 'login', 'status', '-c', CODEX_FILE_STORE], usage: 'app-server' },
};
export const CODEX_APP_SERVER = ['codex', 'app-server', '-c', CODEX_FILE_STORE, '-c', 'history.persistence="none"'];

/** The person's Allow for a runner, kept as a setting. */
export const probeOkKey = (uid: number, runner: ProbeRunner) => `runner-probe:ok:user:${uid}:${runner}`;
/** The card that asks it, while it waits: a second call points at it instead of posting another. */
export const probeAskedKey = (uid: number, runner: ProbeRunner) => `runner-probe:asked:user:${uid}:${runner}`;
export const PROBE_ALLOW = 'Allow';
export const PROBE_NOT_NOW = 'Not now';
/** A card left unanswered this long is asked again. */
const ASK_AGAIN_MS = 24 * 3600_000;
const MAX_OUTPUT = 8_000;
const TIMEOUT_MS = 60_000;

const NAMES: Record<ProbeRunner, string> = { agy: 'Gemini (agy)', codex: 'Codex' };

export interface ProbeDeps {
  get: <T>(key: string) => T | null | undefined;
  set: (key: string, value: unknown) => void;
  del: (key: string) => void;
  now: () => number;
  /** The person's own Claude container, or null when they have none (the server login runs their turns). */
  container: (uid: number) => string | null;
  /** Start it if it isn't running, as their own turns do. */
  ensure: (uid: number) => Promise<void>;
  exec: (name: string, argv: string[], opts: { timeout: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** codex's usage windows from its app-server (appServerLimits), or null when it didn't say. */
  limits: (argv: string[]) => Promise<unknown>;
  /** Post the ask on the minion's chat, to that person; returns its link. */
  ask: (card: ReturnType<typeof probeCard>) => string;
}

/** The checked tool arguments, or a 400 that says what to send. */
export function probeArgs(body: Record<string, unknown> | null | undefined): { runner: ProbeRunner; check: ProbeCheck } {
  const runner = body?.runner;
  const check = body?.check;
  if (!PROBE_RUNNERS.includes(runner as ProbeRunner)) throw new HttpError(400, `runner must be ${PROBE_RUNNERS.join(' or ')}`);
  if (!PROBE_CHECKS.includes(check as ProbeCheck)) throw new HttpError(400, `check must be one of ${PROBE_CHECKS.join(', ')}: no other command runs`);
  return { runner: runner as ProbeRunner, check: check as ProbeCheck };
}

export function probeCard(person: { id: number; name: string; login: string }, runner: ProbeRunner, minion: string) {
  const name = NAMES[runner];
  return {
    questions: [
      {
        header: `${runner} check`,
        question: `${minion} wants to run a few fixed ${name} checks in your own Claude container: its version, whether you're signed in, and your usage (and, when it asks for one, a single test image on your plan). It never sees your login files, and nothing else runs. Allow it for your minions from now on?`,
        options: [
          { label: PROBE_ALLOW, description: `Your minions can run these ${runner} checks in your container from now on.`, recommended: true },
          { label: PROBE_NOT_NOW, description: 'Nothing runs; the minion asks again the next time it needs one.' },
        ],
      },
    ],
    to: person.login,
    probe: { uid: person.id, runner },
  };
}

/** A pick on the card: only its person's own Allow counts. Returns the line the chat notes. */
export function probeAnswered(d: Pick<ProbeDeps, 'set' | 'del' | 'now'>, probe: { uid: number; runner: ProbeRunner }, by: { uid: number | null; name: string }, pick: string | undefined): string | null {
  d.del(probeAskedKey(probe.uid, probe.runner));
  if (by.uid !== probe.uid) return `Only the person whose container it is can allow ${probe.runner} checks in it, so ${by.name}'s answer allows nothing: the next check asks them again.`;
  if (pick !== PROBE_ALLOW) return null;
  d.set(probeOkKey(probe.uid, probe.runner), { at: d.now() });
  return null;
}

// Tokens never reach the chat, whatever a CLI prints: JWTs, Google and OpenAI keys and tokens.
const SECRET = /\b(eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+|ya29\.[\w-]{10,}|1\/\/[\w-]{20,}|AIza[\w-]{30,}|sk-[\w-]{20,})/g;
export const masked = (text: string) => text.replace(SECRET, '[hidden]');

/**
 * Run one check for the turn's person. `go` for image: the minion runs its image driver itself once allowed.
 * Without their Allow, asks them on a card (once a day at most) and says so.
 */
export async function runProbe(d: ProbeDeps, person: { id: number; name: string; login: string }, minion: string, runner: ProbeRunner, check: ProbeCheck): Promise<{ output: string; go?: true }> {
  const container = d.container(person.id);
  if (!container) throw new HttpError(409, `${person.name} has no Claude container of their own (their turns run on the server's login), so there is nothing of theirs to check`);
  if (!d.get(probeOkKey(person.id, runner))) {
    const asked = d.get<{ href: string; at: number }>(probeAskedKey(person.id, runner));
    if (asked && d.now() - asked.at < ASK_AGAIN_MS) return { output: `Waiting on ${person.name}'s answer to the card that asks to run ${runner} checks in their container: ${asked.href}. Nothing ran. Name that card in your reply; their answer reaches you, then call again.` };
    const href = d.ask(probeCard(person, runner, minion));
    d.set(probeAskedKey(person.id, runner), { href, at: d.now() });
    return { output: `This is the first ${runner} check in ${person.name}'s container, so it asks them first: ${href}. Nothing ran. Name that card in your reply (it waits on them) and carry on with what doesn't need it; their answer reaches you, then call again.` };
  }
  if (check === 'image') return { output: 'allowed', go: true };
  await d.ensure(person.id);
  const argv = PROBE_COMMANDS[runner][check];
  if (argv === 'app-server') {
    const limits = await d.limits(['podman', 'exec', '-i', container, ...CODEX_APP_SERVER]);
    return { output: limits === null ? "codex's app-server didn't give its usage windows within 20 s (not signed in, or codex is busy)" : masked(JSON.stringify(limits, null, 2)) };
  }
  const r = await d.exec(container, argv, { timeout: TIMEOUT_MS });
  const text = masked(
    stripAnsi(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`)
      .replaceAll('\r', '')
      .trim(),
  );
  const all = `$ ${argv.join(' ')}\n(exit ${r.code ?? 'none: stopped'})\n${text || '(no output)'}`;
  return { output: all.length > MAX_OUTPUT ? `${all.slice(0, MAX_OUTPUT)}\n… (cut)` : all };
}
