// The desktop app's own PC (#3035), end to end on real Windows: the "This computer" card, the tray's dot and menu (real mouse),
// the built-in page when Citadel can't load, and Start with Windows. An install folder as people have it (the feed's launcher,
// its feed pointed at nothing so it downloads nothing, and the newest published build's Citadel.exe with this checkout's
// desktop/), a throwaway profile, on the WCO rig's dev copy (rig.ts up, no driver needed).
// Tailscale is a stand-in found through ProgramFiles, saying what tail.json says: signing the box itself out would cut it off.
//   node companion.mjs <config URL from rig.ts up's box line>
// Prints PASS/FAIL lines (exit 1 on a FAIL); shots land in companion-rig\ in the checkout (fetch_file reads them). It puts the
// Start menu and desktop shortcuts back, and leaves no Run entry.
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cfg, check, connect, cut, finish, icon, input, launch, launcher, menu, mine, origin, pick, ps, runEntries, say, shots, showing, sleep, stop, tail } from './app-rig.mjs';

const CARD = `document.querySelector('#this-pc [role=status]')?.textContent`;

/** One part; a failure in it leaves the rest to run. */
async function part(what, run) {
  try {
    await run();
  } catch (e) {
    check(false, `${what}: ${e.message}`);
    console.log('seen', await c?.ev(`location.href + ' ' + (document.getElementById('this-pc') ?? document.body).innerText.slice(0, 300)`).catch((x) => String(x)));
    await input(`shot ${path.join(shots, `failed-${what.replaceAll(' ', '-')}.png`)}`);
    await input('menu-close');
  }
}

let c;
let items = '';
try {
  launch();
  c = await connect();
  const cookie = cfg.cookie.replace(/^cc_session=/, '');
  await c.send('Network.setCookie', { name: 'cc_session', value: cookie, url: origin });

  // The card, with this PC's own row in the dev copy.
  await c.send('Page.navigate', { url: `${origin}/c/${cfg.route}/machines` });
  await c.until('the app bridge', `!!window.citadelDesktop?.thisPc`);
  const pc = JSON.parse(await c.ev(`window.citadelDesktop.thisPc().then((x) => JSON.stringify(x))`));
  console.log('this PC says', JSON.stringify(pc));
  check(Array.isArray(pc.names) && pc.host === os.hostname() && pc.memory.total === os.totalmem(), 'the app reads this PC: connection names, host, memory');
  const real = ps(`schtasks /query /fo csv /nh | Select-String 'Coordinator agent' | ForEach-Object { $_.Line }`);
  check(!real === !pc.names.length, `its connection names match the scheduled tasks (${pc.names.join(', ') || 'none'})`);
  if (!pc.names.length) {
    await c.until('the card', `${CARD} === 'Not connected yet'`);
    await c.shot('0-not-connected');
  }
  const name = pc.names[0] ?? 'rig-pc';
  const made = await c.ev(`(async () => {
    const ask = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const all = await fetch('/api/machines').then((r) => r.json());
    const m = (all.machines ?? all).find((x) => x.name === ${JSON.stringify(name)}) ?? (await (await ask('/api/machines', 'POST', { name: ${JSON.stringify(name)} })).json()).machine;
    return (await ask('/api/machines/' + m.id + '/roles', 'PATCH', { role: 'turns', on: true })).status;
  })()`);
  check(made === 200, `the dev copy has a computer named ${name}, with Minion turns on (${made})`);
  // A dev copy takes no machine's connection, so the page is told this PC is connected; all else it reads is the server's.
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const mark = (x) => {
        if (x && typeof x === 'object') {
          if (x.name === ${JSON.stringify(name)} && 'online' in x) x.online = true;
          // Its Claude login ran out (#3037), while the part that shows it asks.
          if (x.name === ${JSON.stringify(name)} && x.worker && localStorage.rigExpired) Object.assign(x.worker, { on: true, here: true, host: 'RIG-PC', signs: true, signed_in: true, signin: window.rigPosts ? { id: 's1', n: 1, step: 'starting', why: null } : null, image: { state: 'ready', text: '' }, passed: true, accounts: [{ n: 1, there: 'expired' }] });
          Object.values(x).forEach(mark);
        }
        return x;
      };
      const parse = JSON.parse;
      JSON.parse = (...a) => mark(parse(...a));
      // The sign-in itself is #3025's: its request only has to go out, and is answered here as under way.
      const send = window.fetch;
      window.fetch = (u, o) => (o?.method === 'POST' && /claude-signin$/.test(String(u)) ? ((window.rigPosts = 1), Promise.resolve(new Response(JSON.stringify({ machine: { worker: { signin: { id: 's1', n: 1, step: 'starting', why: null } } } }), { headers: { 'content-type': 'application/json' } }))) ) : send(u, o));
      const json = Response.prototype.json;
      Response.prototype.json = async function () { return mark(await json.call(this)); };
    })()`,
  });
  await c.ev(`location.reload()`);
  await sleep(1500);
  await c.until('the card', `!!${CARD}`);
  await sleep(6000);
  console.log('card:', await c.ev(`document.getElementById('this-pc').innerText.replace(/\\n+/g, ' | ')`));
  check(/\d+%/.test(await c.ev(`document.getElementById('this-pc-numbers').innerText`)), 'the card shows real CPU and memory');
  await c.shot('1-card');

  await part('dots', async () => {
    // Every dot, as the page can ask for them.
    for (const tone of ['ok', 'paused', 'needs', 'trouble']) {
      await c.ev(`window.citadelDesktop.trayState({ tone: '${tone}', word: 'Rig ${tone}', line: '', pause: null })`);
      await sleep(700);
      check(!!(await icon(`2-dot-${tone}`)), `the tray icon shows for ${tone}`);
    }
    await c.ev(`window.citadelDesktop.trayState({ tone: 'ok', word: 'Connected', line: 'Ready for work', pause: 'pause' })`);
    await sleep(500);
    items = await menu('3-menu');
    console.log('menu:', items);
    check(/Connected \| Ready for work.*Pause this PC.*For 1 hour.*Until 8 AM.*Until I resume.*Open Citadel.*Quit \(this PC stays connected\)/.test(items), 'the menu: state, pause choices, Open Citadel, Quit');
  });

  await part('tray pause', async () => {
    // Pause from the menu goes through the page to the server.
    console.log('picked:', await pick('For 1 hour'));
    await c.until('the card to say paused', `/^Paused until/.test(${CARD})`);
    check(true, `the menu's pause reached the card: ${await c.ev(CARD)}`);
    await c.shot('4-paused');
    items = await menu('5-menu-paused');
    check(/Paused until.*Resume now/.test(items), 'the menu then offers Resume now');
    await pick('Resume now');
    await c.until('the card to resume', `!/^Paused/.test(${CARD})`);
    check(true, 'Resume now in the menu resumes it');
  });

  await part('card pause', async () => {
    // The card's own buttons do the same.
    await c.ev(`[...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === 'Until 8 AM').click()`);
    await c.until('the card to say paused', `/^Paused until .*8:00 AM/.test(${CARD})`);
    check(true, `the card's own button pauses too: ${await c.ev(CARD)}`);
    await c.ev(`[...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === 'Resume now').click()`);
    await c.until('the card to resume', `!/^Paused/.test(${CARD})`);
  });

  await part('drop-out', async () => {
    // Citadel drops out under an open page: it stays up and the tray says why; with Tailscale signed out, the built-in page comes.
    await c.ev(`window.rigSame = true`);
    cut(true);
    const lost = async (re) => {
      for (const t0 = Date.now(); Date.now() - t0 < 70_000; await sleep(4000)) {
        const got = await menu();
        if (re.test(got)) return got;
        await input('menu-close');
      }
      return '';
    };
    items = await lost(/Can.t reach Citadel \| Citadel isn.t answering/);
    check(!!items && (await c.ev(`window.rigSame === true`)), 'dropped out under an open page: the tray says why, and the page stays');
    await input('menu-close');
    say('NeedsLogin');
    await c.until('the built-in page by itself', `document.getElementById('why')?.textContent === 'Tailscale is signed out on this PC'`, 60000);
    check(true, 'Tailscale signed out under an open page: the built-in page comes by itself');
    items = await menu('6-menu-signed-out');
    check(/Tailscale is signed out.*Open Tailscale/.test(items), 'the tray offers Open Tailscale');
    await input('menu-close');
    say('Running');
    cut(false);
    await c.until('Citadel again', `location.origin === ${JSON.stringify(origin)} && !!${CARD}`, 40000);
    check(true, 'and it comes back by itself');
  });

  say('Running');
  cut(false);
  await part('built-in page', async () => {
    // A load that finds nothing: the built-in page, each reason, and back by itself.
    cut(true);
    await c.send('Page.reload', {});
    const WHY = `document.getElementById('why')?.textContent`;
    await c.until('the built-in page', `location.protocol === 'file:' && ${WHY} === 'Citadel isn’t answering'`, 40000);
    check(true, 'Citadel not answering: the built-in page says so');
    await c.shot('7-citadel');
    items = await menu('7-menu-citadel');
    check(/Can.t reach Citadel \| Citadel isn.t answering/.test(items), `the tray says so too (${items.slice(0, 60)})`);
    await input('menu-close');
    for (const [state, want] of [
      ['NeedsLogin', 'Tailscale is signed out on this PC'],
      ['Stopped', 'Tailscale is off on this PC'],
    ]) {
      say(state);
      await c.until(want, `${WHY} === ${JSON.stringify(want)}`);
      check(true, `${state}: ${want}`);
      await c.shot(`8-${state}`);
    }
    await c.ev(`document.getElementById('tail').click()`);
    for (let i = 0; i < 20 && !existsSync(path.join(tail, 'opened')); i++) await sleep(250);
    check(existsSync(path.join(tail, 'opened')), 'Open Tailscale opens it');
    check((await c.ev(`window.citadelDesktop.thisPc()`)) === null, 'the built-in page can’t ask for the PC’s details');
    say('Running');
    cut(false);
    await c.until('Citadel again', `location.origin === ${JSON.stringify(origin)} && !!${CARD}`, 40000);
    check(true, 'it comes back by itself, to the page it was on');
  });

  say('Running');
  cut(false);
  await part('login ran out', async () => {
    await c.until('Citadel again', `!!${CARD}`, 40000);
    await c.ev(`localStorage.rigExpired = '1'; location.reload()`);
    await c.until('the card to ask for the sign-in', `${CARD} === 'Needs a Claude sign-in'`, 40000);
    await c.shot('10-login-card');
    check(!!(await icon('10-dot-login')), 'the tray icon shows for an expired login');
    items = await menu('11-menu-login');
    check(/Needs a Claude sign-in.*Sign in to Claude/.test(items), `the tray menu offers the sign-in (${items.slice(0, 80)})`);
    await input('menu-close');
    await c.ev(`location.hash = '#/p/${cfg.route.split('/').pop()}'`);
    await sleep(1500);
    await menu();
    await pick('Sign in to Claude');
    const BUSY = `/Starting Claude Code/.test(document.querySelector('.worker-login-busy')?.textContent)`;
    await c.until('the sign-in to start from the menu', `location.hash.includes('/machines/') && ${BUSY}`);
    check(true, 'the menu item opens this PC’s sign-in and starts it');
    await c.shot('12-signin');
    await c.ev(`localStorage.removeItem('rigExpired'); location.hash = '${cfg.route}/machines'; location.reload()`);
  });

  say('Running');
  cut(false);
  await part('start with Windows', async () => {
    await c.until('Citadel again', `!!${CARD}`, 40000);
    // Start with Windows: the real switch, the Run entry, and what that entry starts.
    check(!runEntries(), 'Start with Windows is off at first');
    check(await c.ev(`!document.getElementById('this-pc-start').checked`), 'its tickbox is unticked');
    await c.ev(`document.getElementById('this-pc-start').click()`);
    await sleep(1500);
    const entry = runEntries();
    console.log('run entry:', entry);
    check(entry.toLowerCase().includes(launcher.toLowerCase()) && /--tray-restart/.test(entry), 'ticked: Windows starts the launcher, hidden');
    await c.ev(`location.reload()`);
    await sleep(1500);
    await c.until('the tickbox still ticked', `document.getElementById('this-pc-start')?.checked`);
    check(true, 'still ticked after a reload');
    await c.shot('9-start-on');
    c.close();
    await stop();
    launch(['--tray-restart']);
    c = await connect();
    await c.until('the page', `!!document.body`);
    await sleep(3000);
    check(!showing(), 'started that way, no window shows');
    check(!!(await icon()), 'and its tray icon is there');
    await c.until('the bridge', `!!window.citadelDesktop?.startWithWindows`);
    await c.ev(`window.citadelDesktop.startWithWindows(false)`);
    await sleep(1000);
    check(!runEntries(), 'switched off: the Run entry is gone');
    items = await menu();
    await pick('^Quit');
    for (let i = 0; i < 20 && mine().length; i++) await sleep(500);
    check(!mine().length, 'Quit in the menu ends the app and its launcher');
  });
} catch (e) {
  check(false, e.message);
  console.log('seen', await c?.ev(`location.href + ' ' + document.body.innerText.slice(0, 400)`).catch((x) => String(x)));
  await input(`shot ${path.join(shots, 'failed.png')}`);
}

c?.close();
await finish();
