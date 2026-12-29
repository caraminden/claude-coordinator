// What the desktop app says of the PC it runs on (#3035), kept apart from Electron so test/desktop-companion.test.ts can run it.
// The connection's scheduled tasks are read by name only: their actions hold its token, so those are never asked for, and
// nothing read here is logged.
const { execFile } = require('node:child_process');
const os = require('node:os');
const { join } = require('node:path');

/** The connections' names from `schtasks /query /fo csv /nh`: "Coordinator agent (<name>)" (public/machine-setup.js taskName) and its twin " at boot". */
function connectionNames(csv) {
  const names = [...String(csv).matchAll(/^"\\Coordinator agent \(([a-z0-9-]{1,30})\)(?: at boot)?"/gm)].map((m) => m[1]);
  return [...new Set(names)];
}

/** Percent of every core in use between two os.cpus() readings; null without an earlier one. */
function cpuBetween(was, now) {
  if (!was || was.length !== now.length) return null;
  let busy = 0, all = 0;
  now.forEach((c, i) => {
    for (const k of Object.keys(c.times)) {
      const d = c.times[k] - was[i].times[k];
      all += d;
      if (k !== 'idle') busy += d;
    }
  });
  return all > 0 ? Math.max(0, Math.min(100, (busy / all) * 100)) : null;
}

const system = (exe) => join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);
const taskNames = () => new Promise((done) => execFile(system('schtasks.exe'), ['/query', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 15_000, maxBuffer: 8e6 }, (_err, out) => done(connectionNames(out))));

/** Restart the PC; false when Windows wouldn't. No /f, and /t 0 as any longer wait means it: an app with unsaved work may still hold it. */
const restart = () => new Promise((done) => execFile(system('shutdown.exe'), ['/r', '/t', '0'], { windowsHide: true, timeout: 15_000 }, (err) => done(!err)));

/** Reads the PC: its tasks once a minute (a process each time) or when asked `fresh`, its load on every ask. */
function thisPc(readNames = taskNames) {
  let names = null, at = 0, cpus = null;
  return async (fresh = false) => {
    if (fresh || !names || Date.now() - at > 60_000) {
      at = Date.now();
      names = await readNames();
    }
    const now = os.cpus();
    const cpu = cpuBetween(cpus, now);
    cpus = now;
    return { names, host: os.hostname(), cpu, memory: { used: os.totalmem() - os.freemem(), total: os.totalmem() } };
  };
}

module.exports = { connectionNames, cpuBetween, restart, thisPc };
