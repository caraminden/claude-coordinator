// Phones: the on-screen keyboard has no event of its own. The visual viewport shrinks for it (in the installed app the
// whole page does), and closing it with Android's back gesture leaves the field focused, so focus alone can't tell.
import { followChat, scrollToBottom } from './core.js';
import { renderCardJump } from './thread.js';
import { fitHeight } from './ui/composer.js';

/**
 * Call `update(open)` whenever the keyboard may have opened or closed, or focus moved. Returns a stop.
 * @param {(open: boolean) => void} update
 * @returns {() => void}
 */
export function watchKeyboard(update) {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  // Times the scale, so a pinch zoom doesn't read as a keyboard.
  const height = () => vv.height * vv.scale;
  let tallest = Math.max(height(), innerHeight);
  const run = () => {
    tallest = Math.max(tallest, height(), innerHeight);
    update(matchMedia('(max-width: 800px)').matches && height() < tallest - 120);
  };
  // Focus moves in the middle of a tap (on mousedown): look after its click.
  const later = () => setTimeout(run);
  // A rotated phone has a new tallest height.
  const onTurn = () => {
    tallest = 0;
    run();
  };
  screen.orientation?.addEventListener('change', onTurn);
  vv.addEventListener('resize', run);
  vv.addEventListener('scroll', run);
  addEventListener('focusin', later);
  addEventListener('blur', later, true);
  return () => {
    vv.removeEventListener('resize', run);
    vv.removeEventListener('scroll', run);
    removeEventListener('focusin', later);
    removeEventListener('blur', later, true);
    screen.orientation?.removeEventListener('change', onTurn);
  };
}

// Anything typed into in the chat's log: a card's answer, added words, Revise box, secret.
const CARD_FIELD = '#log :is(textarea, input:not([type=checkbox], [type=radio], [type=file], [type=button], [type=submit]))';

/** While the keyboard is up for a card's field, the composer and its waiting strip give the card their height (#3029). */
export function hideComposerForCardFields() {
  let open = false;
  let pressed = false;
  const apply = () => {
    // Not mid-tap: the composer coming back would move the card's button from under the finger.
    if (pressed) return;
    const field = document.activeElement?.matches(CARD_FIELD) ? document.activeElement : null;
    const hide = open && !!field;
    if (hide === document.body.classList.contains('typing-on-card')) return;
    const follow = followChat;
    document.body.classList.toggle('typing-on-card', hide);
    // A draft's box redrawn while hidden has no height to measure: fit it again.
    const box = /** @type {HTMLTextAreaElement | null} */ (document.querySelector('.chat > .composer [data-part="message-box"]'));
    if (!hide && box?.value) fitHeight(box);
    if (follow) scrollToBottom();
    field?.scrollIntoView({ block: 'nearest' });
    // The hidden composer measured every card as out of sight (thread.js openCardsOutOfView).
    renderCardJump();
  };
  watchKeyboard((up) => {
    open = up;
    apply();
  });
  addEventListener('pointerdown', () => (pressed = true), true);
  const release = () => {
    pressed = false;
    // After the tap's own mouse events and click.
    setTimeout(apply);
  };
  addEventListener('pointerup', release, true);
  addEventListener('pointercancel', release, true);
}
