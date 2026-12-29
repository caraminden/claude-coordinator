// Runs Citadel's connection script on this PC (#3036, Fix it; #3038, Set up this PC), hidden, and says each step as it goes. It is the script people
// paste (tools/lend/lend.ps1), so the button and the paste stay one. Kept apart from Electron so test/desktop-fix.test.ts can
// run it. Nothing here comes from a page: the caller builds the address from Citadel's own and a name this PC's tasks have, or a join code.
// The connection's token never leaves the script; what is shown of a log has any token cut out.
const { spawn } = require('node:child_process');
const { open } = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');

const STEP = 'CITADEL-STEP ';
const STATES = new Set(['running', 'ok', 'warn', 'fail']);
/** Node's download on a slow line is the long part. */
const LIMIT_MIN = 10;
/** A setup's: Git and WSL download too, and Windows waits for a Yes. */
const SETUP_LIMIT_MIN = 45;
/** The last steps a run ends well on: the second waits for the PC's restart, after which the script runs itself again. */
const ENDS = new Set(['done ok', 'restart warn']);
const AGAIN = 'Try again in a minute.';
const JOIN_CODE = /^cj_[2-9A-HJ-NP-Z]{12}$/; // src/machine-join.ts's

/** Whether Set up this PC may run for `who`: a join code only while this PC has no connection, else only the name of one it has. */
const setupTakes = (names, who) => (names.length ? names.includes(who) : JOIN_CODE.test(who));

/** A step from one line of the script's output (lend.ps1 Write-Step with $App), or null for any other line. */
function stepOf(line) {
  if (!line.startsWith(STEP)) return null;
  try {
    const { key, state, text } = JSON.parse(line.slice(STEP.length));
    return /^[a-z-]{1,20}$/.test(key) && STATES.has(state) && typeof text === 'string' ? { key, state, text: text.slice(0, 300) } : null;
  } catch { return null; }
}

const noTokens = (text) => text.replace(/\b(ccm|cj)_[\w-]+/g, '$1_…');

/** The script through stdin, so no file and no execution policy is in the way: what the paste does with `iex`. */
const powershell = () => spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', 'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; iex ([Console]::In.ReadToEnd())'], { windowsHide: true });

/**
 * One run at a time. `get(url)`: fetch, with the window's sign-in; `changed(run)`: told at each step. A run is { name, setup (it is
 * Set up this PC, whose name isn't known yet), state: 'running' | 'done' | 'failed', steps, why (a failure in plain words), at
 * (when it ended) }.
 */
function connectScript({ get, changed, start = powershell, home = os.homedir(), limitMs }) {
  let run = null, said = [];
  const set = (more) => changed((run = { ...run, ...more }));
  const fail = (why) => set({ state: 'failed', why, at: Date.now() });

  async function script(url) {
    let res;
    try { res = await get(url); } catch { throw new Error(`Citadel didn’t answer. ${AGAIN}`); }
    if (!res.ok) throw new Error(`Citadel answered ${res.status}. ${AGAIN}`);
    const text = await res.text();
    // A sign-in page or a proxy's word is never run.
    if (!text.startsWith("$CitadelUrl = '")) throw new Error(`Citadel sent something else than the script. ${AGAIN}`);
    return text;
  }

  function play(text) {
    return new Promise((done) => {
      const p = start();
      const min = run.setup ? SETUP_LIMIT_MIN : LIMIT_MIN;
      // Once it has ended, a child it left holding its output says nothing to the next run.
      const end = () => { clearTimeout(timer); p.stdout.destroy(); p.stderr.destroy(); p.removeAllListeners('close'); done(); };
      const timer = setTimeout(() => { p.kill(); fail(`It took more than ${min} minutes, so it was stopped.`); end(); }, limitMs ?? min * 60_000);
      const line = (l) => {
        const step = stepOf(l);
        said = [...said, step ? step.text : l].slice(-200);
        if (step && run.state === 'running') set({ steps: [...run.steps.filter((s) => s.key !== step.key), step] });
      };
      // Each stream's own unfinished line, so words on one never run into a step on the other.
      const rest = ['', ''];
      [p.stdout, p.stderr].forEach((s, i) => s.setEncoding('utf8').on('data', (d) => {
        const lines = (rest[i] + d).split(/\r?\n/);
        rest[i] = lines.pop();
        lines.forEach(line);
      }));
      p.on('error', () => { fail('Windows PowerShell didn’t start on this PC.'); end(); });
      p.on('close', () => {
        rest.filter(Boolean).forEach(line);
        const last = run.steps.at(-1);
        if (ENDS.has(`${last?.key} ${last?.state}`)) set({ state: 'done', at: Date.now() });
        else fail(last?.state === 'fail' ? last.text : 'It stopped part way without saying why.');
        end();
      });
      p.stdin.on('error', () => {}).end(text);
    });
  }

  return {
    now: () => run,
    /** Fetch the script from `url` and run it for `name`; resolves when it ends. False: one is running already. */
    async run(name, url, setup = false) {
      if (run?.state === 'running') return false;
      said = [];
      run = null;
      set({ name, setup, state: 'running', steps: [], why: '', at: 0 });
      try { await play(await script(url)); } catch (e) { fail(e.message); }
      return true;
    },
    /** The end of `name`'s own log, then what the last run said. */
    async log(name) {
      let tail = 'It has no log yet.';
      try {
        const f = await open(join(home, 'coordinator-agent', `machine-agent-${name}.log`));
        try {
          const { size } = await f.stat();
          const { buffer, bytesRead } = await f.read(Buffer.alloc(16_384), 0, 16_384, Math.max(0, size - 16_384));
          tail = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/).filter(Boolean).slice(-40).join('\n') || tail;
        } finally { await f.close(); }
      } catch {}
      return noTokens(said.length && (run?.setup || run?.name === name) ? `${tail}\n\n${run.setup ? 'Setup' : 'Fix it'}:\n${said.join('\n')}` : tail);
    },
  };
}

module.exports = { connectScript, noTokens, setupTakes, stepOf };
