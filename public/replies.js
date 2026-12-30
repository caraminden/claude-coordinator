// One-tap replies (#105): the short go-aheads a minion offers at the end of a turn (set_thread_status
// replies), as buttons that send their text as your message. They go once anyone writes or a turn starts.
import { h } from './base.js';
/** @import { Ticket } from './types.js' */
import { answerNow } from './inbox.js';

/**
 * The minion's replies as a row of buttons, or '' when it offers none (or is running or dismissed).
 * `send` sends a reply's text. Only the minion's own chat shows them (#130), never the list or inbox rows.
 */
/** @param {Ticket} t @param {(text: string, tap?: boolean) => Promise<unknown>} send */
export function replyChips(t, send) {
  if (!t.replies?.length || t.status === 'running' || t.status === 'closed') return '';
  const box = h('span', { class: 'replies', role: 'group', 'aria-label': 'One-tap replies' });
  box.append(
    ...t.replies.map((text) =>
      h(
        'button',
        {
          type: 'button',
          class: 'reply-chip',
          title: `Send "${text}" to the minion`,
          onclick: (/** @type {MouseEvent} */ e) => {
            // The message shows in the chat at once, queued and retried as the composer's are (composer.js send); the
            // other replies stay tappable, and one that finally didn't go frees this one again.
            const tapped = /** @type {HTMLButtonElement} */ (e.currentTarget);
            /** @param {boolean} on */
            const mark = (on) => {
              tapped.disabled = on;
              tapped.classList.toggle('sent', on);
            };
            mark(true);
            const unanswer = answerNow(t.id, (/** @type {{ kind: string }} */ i) => i.kind === 'replies'); // #1409: the strip and pill drop it at the tap
            const free = () => {
              mark(false);
              unanswer();
            };
            // On hold (#3125): nothing was sent, so the button isn't marked as sent.
            send(text, true).then((r) => /** @type {{ held?: boolean } | null} */ (r)?.held && free(), free);
          },
        },
        text,
      ),
    ),
  );
  return box;
}
