// Why Citadel can't load (#3035), kept apart from Electron so test/desktop-companion.test.ts can run it: no internet, Tailscale
// not up on this PC, or Citadel not answering. The app's built-in page (offline.html) shows it.
const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const net = require('node:net');
const { join } = require('node:path');

const folder = () => join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale');

/** A failed load the page should answer for: not one the app or a click cancelled (-3, ERR_ABORTED). */
const failed = (code) => code !== 0 && code !== -3;
/** What a proxy says for a server that isn't there. */
const gone = (status) => status === 502 || status === 503 || status === 504;

/**
 * Tailscale from `tailscale status --json` (ipn.State's names): 'up', 'signed-out', or 'stopped' (switched off, or its
 * service not running, which prints no JSON). NoState and Starting are on their way up, so they count as stopped only until the next look.
 */
function tailscaleState(json) {
  let state;
  try { state = JSON.parse(json)?.BackendState; } catch { return 'stopped'; }
  if (state === 'Running') return 'up';
  return state === 'NeedsLogin' || state === 'NeedsMachineAuth' ? 'signed-out' : 'stopped';
}

function tailscale() {
  const exe = join(folder(), 'tailscale.exe');
  if (!existsSync(exe)) return Promise.resolve('missing');
  return new Promise((done) => execFile(exe, ['status', '--json', '--peers=false'], { windowsHide: true, timeout: 5000 }, (_err, out) => done(tailscaleState(out))));
}

/** Whether this PC reaches the internet: Tailscale's own sign-in server, which it needs anyway, takes a connection. */
function internet() {
  return new Promise((done) => {
    const s = net.connect({ host: 'login.tailscale.com', port: 443, timeout: 5000 });
    const end = (ok) => { s.destroy(); done(ok); };
    s.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false));
  });
}

/** 'internet', 'signed-out', 'stopped', 'missing' (no Tailscale on this PC) or 'citadel'. */
async function whyNot(look = { internet, tailscale }) {
  const [online, tail] = await Promise.all([look.internet(), look.tailscale()]);
  if (!online) return 'internet';
  return tail === 'up' ? 'citadel' : tail;
}

/** Whether `frame` (an IPC event's senderFrame) is the app's own page at `page`, on top: nothing else may ask what it asks. */
const fromOwnPage = (frame, page) => !!frame && !frame.parent && frame.url === page;

module.exports = { fromOwnPage, failed, gone, tailscaleState, whyNot, tailscaleApp: () => join(folder(), 'tailscale-ipn.exe') };
