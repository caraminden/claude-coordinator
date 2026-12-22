// Runs one command in a person's container once their Codex login is safe to use beside their other runs
// (src/codex-lock.ts): runner_probe's model check (#2823), from a copy in their turns folder.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexLock } from './codex-lock.ts';

/** Their Codex can be busy for a whole turn (a serial login): give up rather than queue behind it. */
const busy = setTimeout(() => {
  console.error('Their Codex is busy with another run: nothing ran. Try again later.');
  process.exit(75);
}, 60_000);
const gate = await codexLock(process.env.CODEX_HOME || join(homedir(), '.codex'), () => {});
clearTimeout(busy);
const [cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
child.on('exit', (code) => {
  gate.unlock();
  process.exitCode = code ?? 1;
});
