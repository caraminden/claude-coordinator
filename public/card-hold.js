// A Ship It card the Taskmaster holds or withdrew (#3125): what the card says, and what a press on one still on an open page gets. The server's half: src/card-hold.ts.
import { api, h } from './base.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';
/** @import { CardHold } from './types.js' */

/** @param {CardHold} hold */
const goTo = (hold) => ({ label: 'See the newer question', run: () => void (location.hash = /** @type {string} */ (hold.href)) });

/** The hold in an error a press got, or undefined: any other failure. @param {unknown} err */
export const holdOf = (err) => /** @type {{ data?: { hold?: CardHold } }} */ (err).data?.hold;

/** What a refused press says, with the newer question a click away. @param {unknown} err */
export function heldToast(err) {
  const hold = /** @type {CardHold} */ (holdOf(err));
  toast(/** @type {Error} */ (err).message, hold.href ? { action: goTo(hold) } : {});
  return { held: true };
}

/**
 * The notice on a held or withdrawn card: why, the newer question, and for a held one its way off. `redraw` draws the card with
 * the hold given, or none.
 * @param {number} ticketId @param {string} name "Ship It" or "Merge" @param {CardHold} hold @param {(hold: CardHold | null) => void} redraw
 */
export function holdNote(ticketId, name, hold, redraw) {
  const link = hold.href ? h('a', { href: hold.href }, 'See the newer question') : '';
  const words = hold.withdrawn ? [h('strong', {}, 'Withdrawn by the Taskmaster'), `: ${hold.why}. Nothing shipped.`] : [h('strong', {}, 'On hold'), `: ${hold.why}. The Taskmaster asked you something newer about this work, so ${name} does nothing for now.`];
  const lift = () =>
    optimistic({
      key: `hold:${ticketId}`,
      apply: () => redraw(null),
      send: () => api(`api/tickets/${ticketId}/ship-card`, { method: 'POST', body: { action: 'lift' } }),
      undo: () => redraw(hold),
      label: 'take the card off hold',
    });
  const off = hold.withdrawn ? '' : h('button', { type: 'button', class: 'secondary small', title: `${name} works again, whatever the newer question says`, onclick: lift }, 'Take it off hold');
  return h('div', { class: 'cui-notice card-hold', 'data-tone': hold.withdrawn ? 'neutral' : 'warn', role: 'status' }, h('p', {}, ...words), link || off ? h('div', { class: 'card-hold-acts' }, link, off) : '');
}
