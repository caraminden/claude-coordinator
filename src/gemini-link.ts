// Signing in to Gemini from Settings (#2583, ADR 0049), like Codex's (src/codex-link.ts): `agy -p /usage` runs in the
// person's own container, Settings shows Google's sign-in link, and the person pastes back the code Google shows them,
// which goes to agy's stdin. agy keeps the login in a file in their volume (AGY_CLI_FORCE_FILE_TOKEN_STORAGE, in the
// image): Citadel never reads, stores or relays it. Whether they're signed in is what `agy models` says, kept as a
// setting so a turn's start needn't ask.
import { spawn, type ChildProcess } from 'node:child_process';
import { stripAnsi, type ClaudeLink } from './claude-link.ts';
import { Containers } from './containers.ts';
import type { GeminiUsage } from './gemini.ts';
import { thrown } from './thrown.ts';

/** What it uses of the person's Claude container and of podman. */
type GeminiClaude = Pick<ClaudeLink, 'volumeHome' | 'serverLogin' | 'name' | 'ensure'>;
type GeminiContainers = Pick<Containers, 'status' | 'exec'>;

export type GeminiState = 'no container' | 'not linked' | 'starting' | 'waiting' | 'checking' | 'linked';

export interface GeminiStatus {
  state: GeminiState;
  url?: string;
  /** When agy stops waiting for the code (ms): it waits 60 seconds from showing the link. */
  until?: number;
  error?: string;
}

interface Login {
  child: ChildProcess | null;
  out: string;
  url?: string;
  until?: number;
  /** The code went in: agy is checking it with Google. */
  sent?: boolean;
  error?: string;
  done?: boolean;
}

/** Whether a person's agy is signed in, as last checked. */
export const geminiLinkedKey = (uid: number) => `gemini:linked:user:${uid}`;
/** Settings reads a person's Gemini usage at most this often: each read is a short agy run in their container. */
const USAGE_EVERY_MS = 5 * 60_000;
/** agy's own wait for the pasted code, from when it shows the link. */
const CODE_WAIT_MS = 60_000;
/** agy signs in only on a terminal: with plain pipes it refuses at once and never reads the pasted code (#2583, checked
 * against agy 1.5.21). `script` gives it one; `stty -echo` keeps the pasted code out of what it prints. */
export const SIGN_IN = ['script', '-qefc', 'stty -echo; exec agy -p /usage', '/dev/null'];

export class GeminiLink {
  private logins = new Map<number, Login>();
  private usageAt = new Map<number, number>();
  private claude: GeminiClaude;
  private containers: GeminiContainers;
  private run: typeof spawn;
  private get: (k: string) => unknown;
  private set: (k: string, v: unknown) => void;

  constructor(claude: GeminiClaude, settings: { get: (k: string) => unknown; set: (k: string, v: unknown) => void }, containers: GeminiContainers = new Containers(), run: typeof spawn = spawn) {
    this.claude = claude;
    this.containers = containers;
    this.run = run;
    this.get = settings.get;
    this.set = settings.set;
  }

  status(uid: number): GeminiStatus {
    // Gemini runs only in a person's container (their Claude one, or the server login's Codex one), where the turn's hook is.
    if (!this.claude.volumeHome(uid) && !this.claude.serverLogin(uid)) return { state: 'no container' };
    const login = this.logins.get(uid);
    if (this.get(geminiLinkedKey(uid)) === true) {
      if (login?.done) this.logins.delete(uid);
      return { state: 'linked' };
    }
    const error = login?.error ? { error: login.error } : {};
    if (login && !login.done && !login.error) return login.sent ? { state: 'checking' } : login.url ? { state: 'waiting', url: login.url, until: login.until } : { state: 'starting' };
    return { state: 'not linked', ...error };
  }

  /** Ask a signed-in person's agy whether they still are (`agy models`), if their container is running: never started for this. Signing in sets it (link). */
  async refresh(uid: number): Promise<void> {
    if (this.status(uid).state !== 'linked' || this.logins.get(uid)?.child) return;
    if ((await this.containers.status(this.claude.name(uid))).state !== 'running') return;
    const r = await this.containers.exec(this.claude.name(uid), ['agy', 'models'], { timeout: 30_000 }).catch(() => null);
    if (!r) return;
    const out = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0) this.set(geminiLinkedKey(uid), true);
    else if (/sign in|authenticat/i.test(out)) this.set(geminiLinkedKey(uid), null);
  }

  /** A Gemini turn found them signed out (src/gemini-turn.ts says so): Settings shows Sign in again. */
  signedOut(uid: number) {
    this.set(geminiLinkedKey(uid), null);
  }

  /** Start the sign-in in their container; resolves once Google's link is out (or it failed). */
  async link(uid: number, onUsage?: (text: string) => void): Promise<GeminiStatus> {
    this.cancel(uid);
    const login: Login = { child: null, out: '' };
    this.logins.set(uid, login);
    try {
      await this.claude.ensure(uid);
      if (this.logins.get(uid) !== login) return this.status(uid);
      const child = this.run('podman', ['exec', '-i', this.claude.name(uid), ...SIGN_IN], { stdio: ['pipe', 'pipe', 'pipe'] });
      login.child = child;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          login.error ??= "Gemini's sign-in didn't show a link within 60 seconds.";
          child.kill();
          resolve();
        }, 60_000);
        const take = (buf: Buffer) => {
          login.out = (login.out + stripAnsi(buf.toString()).replaceAll('\r', '')).slice(-20_000);
          const url = signInUrl(login.out);
          if (url && !login.url) {
            Object.assign(login, { url, until: Date.now() + CODE_WAIT_MS });
            clearTimeout(timer);
            resolve();
          }
        };
        child.stdout!.on('data', take);
        child.stderr!.on('data', take);
        child.stdin!.on('error', () => {});
        child.on('error', (err) => {
          clearTimeout(timer);
          login.error = `Couldn't start Gemini's sign-in: ${err.message}`;
          login.child = null;
          login.done = true;
          resolve();
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          login.child = null;
          if (this.logins.get(uid) !== login) return resolve();
          // Already signed in: agy printed the usage report with no link at all.
          if (code === 0) {
            this.set(geminiLinkedKey(uid), true);
            onUsage?.(usageText(login.out));
          } else login.error ??= signInError(code, login.out, !!login.sent, !!login.url);
          login.done = true;
          resolve();
        });
      });
    } catch (err) {
      login.error = thrown(err).message;
      login.done = true;
    }
    return this.status(uid);
  }

  /** The code Google showed them, into the waiting sign-in. */
  code(uid: number, code: string): GeminiStatus {
    const login = this.logins.get(uid);
    if (!login?.child || !login.url || login.sent) throw new Error('No Gemini sign-in is waiting for a code: start it again.');
    if (!/^[\w./~-]{8,2048}$/.test(code)) throw new Error("That doesn't look like Google's code: copy the whole code from the page Google showed after you signed in.");
    login.sent = true;
    login.child.stdin!.write(`${code}\n`);
    return this.status(uid);
  }

  /** Stop a sign-in in progress. */
  cancel(uid: number) {
    const login = this.logins.get(uid);
    this.logins.delete(uid);
    login?.child?.kill();
  }

  /** A linked person's Gemini usage report (`agy -p /usage`), if their container is running and it wasn't read in the last USAGE_EVERY_MS. */
  async readUsage(uid: number): Promise<string | null> {
    if (this.status(uid).state !== 'linked' || Date.now() - (this.usageAt.get(uid) ?? 0) < USAGE_EVERY_MS) return null;
    this.usageAt.set(uid, Date.now());
    if ((await this.containers.status(this.claude.name(uid))).state !== 'running') return null;
    const r = await this.containers.exec(this.claude.name(uid), ['agy', '-p', '/usage'], { timeout: 30_000 }).catch(() => null);
    if (r?.code !== 0) {
      if (r && /Authentication required|sign in/i.test(`${r.stdout}\n${r.stderr}`)) this.signedOut(uid);
      return null;
    }
    return usageText(stripAnsi(r.stdout));
  }

  /** Sign out of Gemini in their container (agy's /logout). */
  async unlink(uid: number): Promise<void> {
    this.cancel(uid);
    if (this.status(uid).state !== 'linked') return;
    await this.claude.ensure(uid);
    const r = await this.containers.exec(this.claude.name(uid), ['agy', '-p', '/logout'], { timeout: 60_000 });
    const check = await this.containers.exec(this.claude.name(uid), ['agy', 'models'], { timeout: 30_000 });
    if (check.code === 0) throw new Error(`Gemini didn't sign out: ${lastLines(`${r.stdout}\n${r.stderr}`)}`);
    this.set(geminiLinkedKey(uid), null);
  }
}

/** Google's sign-in link in agy's "Authentication required" output, once it's out. */
export function signInUrl(out: string): string | null {
  return /Please visit the URL to log in:\s*(https:\/\/accounts\.google\.com\/\S+)/.exec(out)?.[1] ?? null;
}

/** The usage report in a `/usage` run's output: everything but its sign-in lines. */
export function usageText(out: string): string {
  return out
    .replace(/^[\s\S]*press Enter:/, '') // the pasted code isn't echoed, so the report starts on the prompt's line
    .split('\n')
    .filter((l) => !/Authentication required|Please visit the URL|https:\/\/|Waiting for authentication|paste the authorization code/.test(l))
    .join('\n')
    .trim();
}

/**
 * The usage report's quota lines: each one with a percentage, its name and when it resets.
 * shortcut: agy's /usage wording is unseen (it needs a plan login); this reads any "<name> … NN% … resets …" line. Check it on Cara's first sign-in.
 */
export function parseUsage(text: string, now = Date.now()): GeminiUsage {
  const quotas = text
    .split('\n')
    .map((l) => l.trim())
    .flatMap((l) => {
      const pct = /(\d+(?:\.\d+)?)\s*%/.exec(l);
      if (!pct) return [];
      const name =
        l
          .slice(0, pct.index)
          .replace(/[:\-–—|│┃█░▓▒\s[\]]+$/u, '')
          .trim() || 'Usage';
      const left = /\b(left|remaining)\b/i.test(l);
      const resets = /resets?\s+(?:in|at|on)?\s*([^|()]+?)\s*(?:[|)]|$)/i.exec(l)?.[1] ?? null;
      return [{ name, usedPercent: left ? Math.max(0, 100 - Number(pct[1])) : Number(pct[1]), resets }];
    });
  return { quotas, tokens: null, updatedAt: now };
}

export function signInError(code: number | null, out: string, sent: boolean, linked = true): string {
  if (code === 127 || /executable file .*not found|agy: not found/i.test(out)) return 'Your container is from before Gemini was added: it updates once no turns run in it. Try again then.';
  if (sent && /invalid_grant|Malformed auth code/i.test(out)) return "Google didn't accept that code. Start again, sign in, and paste the whole code Google shows.";
  // agy's own refusal ends "authentication failed or timed out" too: only a shown link can have timed out.
  if (linked && /timed out|interrupted/i.test(out)) return sent ? "Google didn't take that code in time. Start again and paste the code as soon as Google shows it." : 'Google waits only 60 seconds for the code. Start again, and paste the code as soon as Google shows it.';
  return `Gemini's sign-in ended (${code === null ? 'stopped' : `exit ${code}`}) without signing in: ${lastLines(usageText(out))}`;
}

function lastLines(out: string): string {
  return (
    out
      .trim()
      .split('\n')
      .filter((l) => l.trim())
      .slice(-3)
      .join(' ')
      .slice(-300) || '(no output)'
  );
}
