// runner_probe (#2608, the Minions on Gemini retro's fix 3): one fixed agy or codex command run in the person's own
// Claude container, the one the minion's running turn is for, so a live fact (the CLI's version, its sign-in, its usage)
// needn't come from the person's hands; model (#2823) sends one fixed prompt to a model on Citadel's list. The tripwire still refuses a turn's own podman call into any person's container:
// only the server runs these, from this list, with no terminal and no input, as turns run. The first check of a runner
// asks that person on a card; their Allow is kept, per person and runner, until they take it back by deleting it.
import { stripAnsi } from './claude-link.ts';
import { CODEX_MODELS } from './codex.ts';
import { GEMINI_MODELS, geminiModelFor } from './gemini.ts';
import { HttpError } from './http.ts';

export const PROBE_RUNNERS = ['agy', 'codex'] as const;
export const PROBE_CHECKS = ['version', 'signin', 'usage', 'image', 'model'] as const;
export type ProbeRunner = (typeof PROBE_RUNNERS)[number];
export type ProbeCheck = (typeof PROBE_CHECKS)[number];

/** codex keeps its login in a file in the person's volume, as src/codex-link.ts signs them in. */
const CODEX_FILE_STORE = 'cli_auth_credentials_store="file"';

/** The whole allow-list: the argv each check runs in the container. image runs the image tool's own driver instead (src/mcp-media.ts), into the minion's files folder. */
export const PROBE_COMMANDS: Record<ProbeRunner, Record<Exclude<ProbeCheck, 'image' | 'usage' | 'model'>, string[]> & { usage: string[] | 'app-server' }> = {
  agy: { version: ['agy', '--version'], signin: ['agy', 'models'], usage: ['agy', '-p', '/usage'] },
  // codex has no usage command: its app-server answers account/rateLimits/read (appServerLimits), as Settings reads it.
  codex: { version: ['codex', '--version'], signin: ['codex', 'login', 'status', '-c', CODEX_FILE_STORE], usage: 'app-server' },
};
const MODELS: Record<ProbeRunner, readonly string[]> = { agy: GEMINI_MODELS.map(([id]) => id), codex: CODEX_MODELS.map(([id]) => id) };
/** The model check's only prompt: the caller passes an id from MODELS and nothing else. */
export const MODEL_PROMPT = 'Reply with the single word OK. Use no tools.';
/** The model check's argv, stopped inside the container after MODEL_LIMIT_S (exit 124), both at low effort to use as little of the person's plan as it can. */
export const modelCommand = (runner: ProbeRunner, model: string): string[] => [
  'timeout',
  String(MODEL_LIMIT_S),
  ...(runner === 'agy' ? ['agy', '--model', geminiModelFor(model, 'low'), '-p', MODEL_PROMPT] : ['codex', 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config', '-c', CODEX_FILE_STORE, '-c', 'model_reasoning_effort="low"', '-m', model, MODEL_PROMPT]),
];
export const CODEX_APP_SERVER = ['codex', 'app-server', '-c', CODEX_FILE_STORE, '-c', 'history.persistence="none"'];

/** The person's Allow for a runner, kept as a setting. */
export const probeOkKey = (uid: number, runner: ProbeRunner) => `runner-probe:ok:user:${uid}:${runner}`;
type Allow = { at: number; plan?: boolean };
/** The card that asks it, while it waits: a second call points at it instead of posting another. */
export const probeAskedKey = (uid: number, runner: ProbeRunner) => `runner-probe:asked:user:${uid}:${runner}`;
export const PROBE_ALLOW = 'Allow';
export const PROBE_NOT_NOW = 'Not now';
/** A card left unanswered this long is asked again. */
const ASK_AGAIN_MS = 24 * 3600_000;
const MAX_OUTPUT = 8_000;
const TIMEOUT_MS = 60_000;
const MODEL_LIMIT_S = 90;
/** Past the command's own limit and, for codex, the wait for their lock and a login refresh. */
const MODEL_TIMEOUT_MS = 240_000;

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
  /** `exec` under the person's Codex lock (src/codex-locked.ts): their login's refresh token is single-use. */
  codexLocked: (uid: number, name: string, argv: string[], opts: { timeout: number }) => ReturnType<ProbeDeps['exec']>;
  /** codex's usage windows from its app-server (appServerLimits), or null when it didn't say. */
  limits: (argv: string[]) => Promise<unknown>;
  /** Post the ask on the minion's chat, to that person; returns its link. */
  ask: (card: ReturnType<typeof probeCard>) => string;
}

/** The checked tool arguments, or a 400 that says what to send. */
export function probeArgs(body: Record<string, unknown> | null | undefined): { runner: ProbeRunner; check: ProbeCheck; model?: string } {
  const runner = body?.runner;
  const check = body?.check;
  if (!PROBE_RUNNERS.includes(runner as ProbeRunner)) throw new HttpError(400, `runner must be ${PROBE_RUNNERS.join(' or ')}`);
  if (!PROBE_CHECKS.includes(check as ProbeCheck)) throw new HttpError(400, `check must be one of ${PROBE_CHECKS.join(', ')}: no other command runs`);
  if (check !== 'model') return { runner: runner as ProbeRunner, check: check as ProbeCheck };
  const list = MODELS[runner as ProbeRunner];
  const model = list.find((id) => id === body?.model);
  if (!model) throw new HttpError(400, `model must be one of Citadel's ${runner} models: ${list.join(', ')}. Nothing ran`);
  return { runner: runner as ProbeRunner, check, model };
}

export function probeCard(person: { id: number; name: string; login: string }, runner: ProbeRunner, minion: string) {
  const name = NAMES[runner];
  return {
    questions: [
      {
        header: `${runner} check`,
        question: `${minion} wants to run a few fixed ${name} checks in your own Claude container: its version, whether you're signed in, your usage, and, when it asks for one, a single test image or one short fixed prompt to one of its models (these two use a little of your plan). It never sees your login files, and nothing else runs. Allow it for your minions from now on?`,
        options: [
          { label: PROBE_ALLOW, description: `Your minions can run these ${runner} checks in your container from now on.`, recommended: true },
          { label: PROBE_NOT_NOW, description: 'Nothing runs; the minion asks again the next time it needs one.', why_not: 'The work that asked stays unchecked, and the checks are a short fixed list.' },
        ],
      },
    ],
    to: person.login,
    // plan: this card's wording covers the model check; an Allow from a card without it doesn't.
    probe: { uid: person.id, runner, plan: true },
  };
}

/** A pick on the card: only its person's own Allow counts. Returns the line the chat notes. */
export function probeAnswered(d: Pick<ProbeDeps, 'get' | 'set' | 'del' | 'now'>, probe: { uid: number; runner: ProbeRunner; plan?: boolean }, by: { uid: number | null; name: string }, pick: string | undefined): string | null {
  if (probe.plan || !d.get<{ plan?: boolean }>(probeAskedKey(probe.uid, probe.runner))?.plan) d.del(probeAskedKey(probe.uid, probe.runner));
  if (by.uid !== probe.uid) return `Only the person whose container it is can allow ${probe.runner} checks in it, so ${by.name}'s answer allows nothing: the next check asks them again.`;
  if (pick !== PROBE_ALLOW) return null;
  const key = probeOkKey(probe.uid, probe.runner);
  d.set(key, { at: d.now(), plan: probe.plan || d.get<Allow>(key)?.plan });
  return null;
}

// Tokens never reach the chat, whatever a CLI prints: JWTs, Google and OpenAI keys and tokens.
const SECRET = /\b(eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+|ya29\.[\w-]{10,}|1\/\/[\w-]{20,}|AIza[\w-]{30,}|sk-[\w-]{20,})/g;
export const masked = (text: string) => text.replace(SECRET, '[hidden]');

/** Neither one-shot mode reports the model that served the answer, so an answer is never called proof of it. */
const modelVerdict = (model: string, code: number | null, answered: boolean) => {
  if (code === 124) return `No answer from ${model} within ${MODEL_LIMIT_S} s, so it was stopped: that says nothing about whether their login has it.`;
  if (code !== 0 || !answered) return `No answer from ${model}: what the CLI said is above.`;
  return `The CLI didn't report which model answered: this shows it took ${model} (at low effort) on their login and answered, not that ${model} is the model that did. A "model:" line above only repeats what was asked.`;
};

/**
 * Run one check for the turn's person. `go` for image: the minion runs its image driver itself once allowed.
 * Without their Allow, asks them on a card (once a day at most) and says so.
 */
export async function runProbe(d: ProbeDeps, person: { id: number; name: string; login: string }, minion: string, runner: ProbeRunner, check: ProbeCheck, model?: string): Promise<{ output: string; go?: true }> {
  const container = d.container(person.id);
  if (!container) throw new HttpError(409, `${person.name} has no Claude container of their own (their turns run on the server's login), so there is nothing of theirs to check`);
  const ok = d.get<Allow>(probeOkKey(person.id, runner));
  // An Allow from before the model check covers the older checks only: that one asks once more.
  if (!ok || (check === 'model' && !ok.plan)) {
    const asked = d.get<{ href: string; at: number; plan?: boolean }>(probeAskedKey(person.id, runner));
    if (asked && d.now() - asked.at < ASK_AGAIN_MS && (check !== 'model' || asked.plan)) return { output: `Waiting on ${person.name}'s answer to the card that asks to run ${runner} checks in their container: ${asked.href}. Nothing ran. Name that card in your reply; their answer reaches you, then call again.` };
    const href = d.ask(probeCard(person, runner, minion));
    d.set(probeAskedKey(person.id, runner), { href, at: d.now(), plan: true });
    return {
      output: `${ok ? `${person.name}'s earlier Allow didn't cover the model check, which uses a little of their plan` : `This is the first ${runner} check in ${person.name}'s container`}, so it asks them first: ${href}. Nothing ran. Name that card in your reply (it waits on them) and carry on with what doesn't need it; their answer reaches you, then call again.`,
    };
  }
  if (check === 'image') return { output: 'allowed', go: true };
  await d.ensure(person.id);
  const argv = check === 'model' ? modelCommand(runner, model!) : PROBE_COMMANDS[runner][check];
  if (argv === 'app-server') {
    const limits = await d.limits(['podman', 'exec', '-i', container, ...CODEX_APP_SERVER]);
    return { output: limits === null ? "codex's app-server didn't give its usage windows within 20 s (not signed in, or codex is busy)" : masked(JSON.stringify(limits, null, 2)) };
  }
  const r = check === 'model' && runner === 'codex' ? await d.codexLocked(person.id, container, argv, { timeout: MODEL_TIMEOUT_MS }) : await d.exec(container, argv, { timeout: check === 'model' ? MODEL_TIMEOUT_MS : TIMEOUT_MS });
  const text = masked(
    stripAnsi(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`)
      .replaceAll('\r', '')
      .trim(),
  );
  const all = `$ ${argv.join(' ')}\n(exit ${r.code ?? 'none: stopped'})\n${text || '(no output)'}`;
  const output = all.length > MAX_OUTPUT ? `${all.slice(0, MAX_OUTPUT)}\n… (cut)` : all;
  return { output: check === 'model' ? `${output}\n\n${modelVerdict(model!, r.code, r.stdout.trim() !== '')}` : output };
}
