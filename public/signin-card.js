// The chat's notice that a Claude sign-in expired or runs out soon (src/login-notices.ts), with the way to fix it in it
// (#3106; Cara, 2026-12-29: "This should include a link to where I can fix it, or better the UI to fix it inline in the
// card"). It is read from the card's own words, so one already open has it too.
/** @import { QCard } from './cards.js' */
/** @import { MachineRow } from './types.js' */
import { api, h, me, view } from './base.js';
import { isMine } from './machine-card.js';
import { drawProblems, flowAt, onProblems, refill, signInAt, terminalSteps } from './machine-problems.js';
import { allRows } from './machine-rows.js';
import { signingIn } from './machine-signin.js';
import { toast } from './ui/status.js';

/** Where the words send you, and the part of that page. */
const ROW = 'its row on the Machines page';
const ACCOUNT = 'Settings → Your account → Claude';

/** A sign-in notice: the account, and the computer whose row has its button (null: signed in to elsewhere). Null for any other notice. @param {string} text */
export function readSignIn(text) {
  const m = /^Claude sign-in (?:expired|runs out .+?): Account (\d+)(?: \(.+?\))? on (.+?)\. (?:Your turns|No other account|After that)/.exec(text);
  return m && { n: Number(m[1]), computer: text.includes(ROW) ? m[2] : null };
}

/** Its words, the page they name a link to that spot. @param {string} text @param {string | null} computer @returns {(Node | string)[] | null} null when they name none */
function linked(text, computer) {
  const scheme = view?.projectId ?? view?.projects?.[0]?.id;
  const spot = computer ? ROW : ACCOUNT;
  const at = text.lastIndexOf(spot);
  if (at < 0 || !scheme) return null;
  return [text.slice(0, at), h('a', { href: `#/p/${scheme}/${computer ? `machines/${encodeURIComponent(computer)}` : 'account?show=claude-login'}` }, spot), text.slice(at + spot.length)];
}

/** Each drawn part's own redraw. @type {WeakMap<Element, () => void>} */
const draws = new WeakMap();
/** The machines asked for once, by a page that holds none yet. @type {Promise<void> | null} */
let asking = null;
function readMachines() {
  asking ??= api('api/machines')
    .then(
      (rows) => {
        if (view) view.machines ??= rows;
        drawProblems();
      },
      () => {},
    )
    .finally(() => (asking = null));
  return asking;
}

/**
 * What a sign-in notice adds to its card: its words with the link, and, for the person whose computer it is, the button
 * and the sign-in it starts. Null for any other notice.
 * @param {QCard} card @param {() => void} signed it worked, seen from here
 */
export function signInNotice(card, signed) {
  const text = card.notice ?? '';
  const its = readSignIn(text);
  if (!its) return null;
  const words = linked(text, its.computer);
  if (!its.computer || card.to !== me) return { words, go: null, part: null, close: () => {} };
  const row = () => allRows(/** @type {MachineRow[]} */ (view?.machines ?? [])).find((m) => m.name === its.computer && isMine(m));
  let open = !card.settled;
  /** The sign-in seen under way while this card was open: only its end is this card's. @type {string | null} */
  let seen = null;
  const go = h('button', { type: 'button', class: 'small' }, 'Sign in');
  const part = h('div', { class: 'signin-part' });
  const draw = () => {
    const m = row();
    const s = m?.worker?.signin;
    const mine = s?.n === its.n ? s : null;
    if (open && mine && signingIn(mine) && mine.id) seen = mine.id;
    const done = mine?.step === 'done' && mine.id === seen;
    if (done) signed();
    const other = signingIn(s) && !mine;
    const away = !!m?.worker && !m.worker.here;
    const runs = !!m?.worker?.signs && !away;
    // Until the machines are here the button stands: a press reads them.
    go.hidden = !open || done || signingIn(mine) || (!!view?.machines && !runs);
    go.disabled = !!other;
    refill(
      part,
      m && (done || (open && mine && (signingIn(mine) || mine.step === 'failed')))
        ? [flowAt(m, /** @type {NonNullable<typeof mine>} */ (mine), `card-${card.id}`)]
        : open && other
          ? [h('p', { class: 'muted' }, `Account ${s?.n}'s sign-in is under way there. This one can start after it.`)]
          : open && away
            ? [h('p', { class: 'muted' }, `${m?.name} is offline or asleep. Turn it on to sign in there.`)]
            : open && m?.worker && !runs
              ? terminalSteps(m, its.n)
              : [],
    );
  };
  go.addEventListener('click', async () => {
    if (!row()) await readMachines();
    const m = row();
    if (!m?.worker) return void toast(`Couldn’t read ${its.computer}. Try again.`, { tone: 'danger' });
    if (m.worker.signs && !signingIn(m.worker.signin)) signInAt(m, its.n);
    else drawProblems();
  });
  draws.set(part, draw);
  onProblems('sign-in cards', () => {
    for (const el of document.querySelectorAll('.signin-part')) draws.get(el)?.();
  });
  draw();
  if (open && !view?.machines) void readMachines();
  return {
    words,
    go,
    part,
    /** The card was settled or put away (`shut` false: that was refused). */
    close: (shut = true) => {
      open = !shut;
      draw();
    },
  };
}
