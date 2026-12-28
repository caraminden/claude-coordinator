// Signing a computer in to Claude from any browser (#3025): its owner's Sign in on the Machines page, Claude Code's own
// sign-in run in that computer's worker container (public/worker-agent.mjs signIn), and only Anthropic's link and the
// one-time code passing through here, in memory alone. The program there runs it and says what it printed; how it stands,
// how long it may take and how it ended are decided here, by the helpers perigee's own sign-in uses (src/claude-link.ts).
import { randomBytes } from 'node:crypto';
import { MAX_ACCOUNTS, signInOutcome, signInUrl, stripAnsi } from './claude-link.ts';
import { HttpError } from './http.ts';

type Step = 'starting' | 'link' | 'checking' | 'done' | 'failed';
/** A sign-in as the machine's row shows it: whoever sees the row sees this, so never its link. */
export type SignInView = { id: string; n: number; step: Step; why: string | null };
/** `taken`: the program there has started it. `code`: the pasted code, until the program there has it. */
type SignIn = SignInView & { since: number; url: string | null; code: string | null; taken: boolean };

/** How long each step may take, and how long its end stays on the row. Together under the 15 minutes the container gives itself. */
const LIMIT_MS: Record<Step, number> = { starting: 2 * 60_000, link: 10 * 60_000, checking: 90_000, done: 60_000, failed: 10 * 60_000 };
export const TOO_LONG: Record<Step, string> = {
  starting: "Claude Code didn't show a sign-in link within 2 minutes.",
  link: 'Nobody pasted a code within 10 minutes, so it was stopped.',
  checking: "Claude Code didn't say whether the code worked.",
  done: '',
  failed: '',
};
/** Longer than a dropped connection or two. */
const AWAY_MS = 30_000;

export class WorkerSignIns {
  private now: () => number;
  private all = new Map<number, SignIn>();
  /** The computers heard from since this server started. */
  private met = new Set<number>();

  constructor(now: () => number) {
    this.now = now;
  }

  private running(machineId: number): SignIn | null {
    const s = this.all.get(machineId);
    return s && s.step !== 'done' && s.step !== 'failed' ? s : null;
  }

  private to(s: SignIn, step: Step, why: string | null = null) {
    Object.assign(s, { step, why, since: this.now() });
    if (step !== 'link') s.url = null;
    if (step !== 'checking') s.code = null;
  }

  view(machineId: number): SignInView | null {
    const s = this.all.get(machineId);
    return s ? { id: s.id, n: s.n, step: s.step, why: s.why } : null;
  }

  /** Start one for account `n`; a second click, here or in another tab, joins the one that runs. */
  start(machineId: number, n: number): SignInView {
    if (!(Number.isInteger(n) && n >= 1 && n <= MAX_ACCOUNTS)) throw new HttpError(400, `Accounts are numbered 1 to ${MAX_ACCOUNTS}`);
    const going = this.running(machineId);
    if (going && going.n !== n) throw new HttpError(409, `Account ${going.n} is being signed in there: finish or cancel that first`);
    if (!going) this.all.set(machineId, { id: randomBytes(6).toString('hex'), n, step: 'starting', why: null, since: this.now(), url: null, code: null, taken: false });
    return this.view(machineId)!;
  }

  /** Anthropic's link, for the owner's own page. */
  link(machineId: number): { id: string; url: string } | null {
    const s = this.running(machineId);
    return s?.url ? { id: s.id, url: s.url } : null;
  }

  code(machineId: number, id: unknown, code: string) {
    const s = this.running(machineId);
    if (!s || s.id !== id) throw new HttpError(409, 'That sign-in has ended, and its code with it: start again for a new link');
    if (s.step !== 'link') throw new HttpError(409, s.step === 'checking' ? 'A code is already being checked' : 'Its link is not here yet');
    this.to(s, 'checking');
    s.code = code;
  }

  /** Stop sign-in `id`, or put its result away. One that is no longer there is no error. */
  cancel(machineId: number, id: unknown) {
    if (this.all.get(machineId)?.id === id) this.all.delete(machineId);
  }

  forget(machineId: number) {
    this.all.delete(machineId);
  }

  /** What the program there should be running, in each reply to it: anything else it runs, it stops. */
  ask(machineId: number): { id: string; n: number; code?: string } | null {
    const s = this.running(machineId);
    return s && { id: s.id, n: s.n, ...(s.code === null ? {} : { code: s.code }) };
  }

  /** What the program there says of the one it runs: what it printed, with the code already masked, and how it exited. */
  heard(machineId: number, input: unknown) {
    const said = (input ?? {}) as { id?: unknown; n?: unknown; out?: unknown; coded?: unknown; exit?: unknown; there?: unknown };
    const s = this.running(machineId);
    const first = !this.met.has(machineId);
    this.met.add(machineId);
    // One it still runs from before this server started: sign-ins are kept in memory alone, so say how that one ended.
    if (!s && first && typeof said.id === 'string' && Number.isInteger(said.n)) {
      const done = said.exit === 0 && said.there !== false;
      this.all.set(machineId, { id: said.id, n: Number(said.n), step: done ? 'done' : 'failed', why: done ? null : 'Citadel restarted during the sign-in.', since: this.now(), url: null, code: null, taken: true });
    }
    if (!s) return;
    if (said.id !== s.id) {
      if (s.taken) this.to(s, 'failed', 'Its worker restarted during the sign-in.');
      return;
    }
    s.taken = true;
    if (said.coded === true) s.code = null;
    const out = stripAnsi(typeof said.out === 'string' ? said.out.slice(-20_000) : '');
    const url = signInUrl(out);
    // Something after it, so a link still being printed isn't taken half.
    if (s.step === 'starting' && url && !out.endsWith(url)) {
      this.to(s, 'link');
      s.url = url;
    }
    if (typeof said.exit !== 'number') return;
    if (said.exit === 0) {
      if (said.there === false) return this.to(s, 'failed', "Claude Code said it finished, but that account's folder holds no sign-in.");
      return this.to(s, 'done');
    }
    // The id stands in for a code: nothing printed holds it, and the program there masked the real one.
    const last = signInOutcome(out.replace(/Paste code here[^>\n]*>[ \t]*(\[code\])?/g, ''), s.id).trim();
    // Anthropic's refusal of a code is a bare 400, which tells a person nothing.
    if (s.step === 'checking' && /status code 400\b/.test(last)) return this.to(s, 'failed', "Anthropic didn't take that code. It may be mistyped or too old: try again for a new link.");
    this.to(s, 'failed', `${s.step === 'starting' ? 'Claude Code stopped before it showed a link' : s.step === 'link' ? 'Claude Code stopped before a code was pasted' : "The code didn't work"}.${last ? ` It said: ${last}` : ''}`);
  }

  /** End one that took too long or whose computer went away, `seen` when it last spoke; then its result leaves the row. */
  tick(seen: (machineId: number) => number) {
    const now = this.now();
    for (const [id, s] of this.all) {
      const over = now - s.since > LIMIT_MS[s.step];
      if (s.step === 'done' || s.step === 'failed') over && this.all.delete(id);
      else if (now - seen(id) > AWAY_MS) this.to(s, 'failed', 'That computer went offline during the sign-in.');
      else if (over) this.to(s, 'failed', TOO_LONG[s.step]);
    }
  }
}
