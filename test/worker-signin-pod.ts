// A stand-in podman for a computer's sign-in (#3025): the agent's own script run here, in a folder that plays the worker's
// home, with a fake claude (test/fixtures/fake-claude-signin.sh). Real podman is not in it.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** A login file as Claude Code 2.1.358 leaves it once a renewal is refused (tried with invented tokens, 2026-12-29). */
export const BLANKED = '{"claudeAiOauth":{"accessToken":"","refreshToken":"","scopes":["user:inference"],"subscriptionType":"max","expiresAt":0}}';

export function signInPod(dir: string) {
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(import.meta.dirname, 'fixtures', 'fake-claude-signin.sh'), join(bin, 'claude'));
  let child: ChildProcess | null = null;
  const pod = {
    home,
    /** What podman was asked to run, whole. */
    runs: [] as string[][],
    stops: 0,
    /** What Anthropic says of a login Claude Code looks at (`claude -p /usage`): a refusal blanks its file. */
    refuses: false,
    looks: [] as string[],
    /** One of those looks would have its output kept in the computer's journal. */
    logged: false,
    file: (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : null),
    put: (name: string, text: string) => {
      mkdirSync(join(home, name, '..'), { recursive: true });
      writeFileSync(join(home, name), text);
    },
    /** The fake claude still runs. */
    alive: () => {
      const pid = Number(pod.file('pid'));
      try {
        return pid > 0 && process.kill(pid, 0);
      } catch {
        return false;
      }
    },
    spawn: ((_cmd: string, args: readonly string[]) => {
      pod.runs.push([...args]);
      const env = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a.replace('/home/worker', home)] : []));
      const inside = args.slice(args.indexOf('sh')).map((a) => a.replace('/home/worker', home));
      child = spawn(inside[0], inside.slice(1), { cwd: home, env: { PATH: `${bin}:${process.env.PATH}`, ...Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])) }, stdio: ['pipe', 'pipe', 'pipe'] });
      return child;
    }) as typeof spawn,
    run: async (_cmd: string, args: string[]) => {
      if (args[0] === 'stop' && args.at(-1) === 'citadel-worker-signin') {
        pod.stops++;
        child?.kill('SIGTERM');
      }
      if (args.join(' ').includes(' claude -p /usage ')) {
        const dir = args.find((a) => a.startsWith('CLAUDE_CONFIG_DIR='))?.replace('CLAUDE_CONFIG_DIR=/home/worker/', '') ?? '.claude';
        pod.looks.push(dir);
        pod.logged ||= !args.includes('--log-driver=none');
        if (pod.refuses) pod.put(`${dir}/.credentials.json`, BLANKED);
      }
      if (args[0] === 'volume') return { code: 0, out: `${home}\n`, err: '' };
      // Nothing maps users here, so the plain read (signedSlots) does the reading.
      if (args[0] === 'unshare') return { code: 1, out: '', err: 'not here' };
      return { code: 0, out: args.at(-1) === '--version' ? '2.0.0 (Claude Code)\n' : '', err: '' };
    },
  };
  return pod;
}
