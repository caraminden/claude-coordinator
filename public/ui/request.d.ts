// Citadel UI: the request frame. Types for /apps/_citadel/ui/request.js. A stable API: names and options are
// only ever added (test/ui-contract.test.ts checks this file against the module's exports).
// Like every file in public/ui/, standalone: apps fetch it from /apps/_citadel/ui/ beside the module.

/** A request as `GET /api/contraptions/requests?person=<id>` answers it (your server fetches it with its key). */
export interface Request {
  id: string;
  /** Your request kind's name, e.g. "clips". */
  name?: string;
  /** Your request kind's title, e.g. "Game clips". */
  title?: string | null;
  args?: unknown;
  /** The minion's one line on why it asks. */
  why?: string | null;
  from?: { scheme?: string | null; minion?: number | null; title?: string | null; link?: string | null };
  /** A login, or "anyone". */
  asked?: string;
  claimed_by?: string | null;
  /** open, answered, declined, cancelled or failed. */
  status?: string;
  /** Your page for it, under /apps/<name>/. */
  open?: string | null;
  /** Your 202's one line ("Record 1 clip on your PC"). */
  says?: string | null;
  steps?: string[] | null;
  progress?: { line?: string; done?: number; of?: number } | null;
  /** When it was asked (ISO). */
  at?: string;
}

/** How a request ended: sent from this page, declined from it, or ended in Citadel. */
export type EndKind = 'sent' | 'declined' | 'answered' | 'cancelled';

export interface RequestFrame {
  /** section.cui-request, data-state="ask|sending|declining|sent|declined|answered|cancelled|taken" (taken: someone else claimed an "anyone" request). */
  element: HTMLElement;
  /** div.cui-request-slot: your page's own middle (Peek: its record bar). Hidden once the request ends. */
  slot: HTMLElement;
  readonly state: string;
  /** Redraw with newer fields (a claim, new steps). */
  update(request: Partial<Request>): void;
  /** Whether Send can be pressed yet (false until there's something to send). */
  ready(on: boolean): void;
  /** Show "Sent to #N · 4:12 PM PST" (now unless `at`) with `what` beside it: for a send your page made without the button. */
  sent(info?: { at?: Date | string | number; what?: string }): void;
  /** Show how it ended elsewhere. Pass your cancel callback's `why` straight in: "answered in Citadel" or "cancelled". */
  ended(kind: EndKind | 'answered in Citadel', info?: { at?: Date | string | number; what?: string; reason?: string }): void;
}

/**
 * The frame every request page wears: "Asked by #1046 <title> · for you" (a link to the minion in Citadel's window unless
 * `linkMinion` is false), the why, your `says` and steps, `slot` for your middle, then Can't do it and Send. Send shows
 * "Sending…" while `onSend` runs; its result (`what`: "heavy-stun.peekclip · 3.1 MB") shows beside "Sent to #1046 ·
 * 4:12 PM PST" with Back to Citadel; a throw puts the ask back with a Retry toast. Can't do it asks for a reason (200
 * characters, what `/decline` takes), shows the decline at once and rolls it back with a Retry if `onDecline` throws.
 * A request whose `status` has ended opens on its end line ("Answered" for `answered`: call `sent()` when the answer was
 * this page's). Leave out `onDecline` or `onSend` to hide its button.
 */
export function requestFrame(opts: {
  request: Request;
  onSend?: () => Promise<{ at?: Date | string | number; what?: string } | undefined | void>;
  onDecline?: (reason: string) => Promise<unknown>;
  /** For an "anyone" request nobody has claimed: called once as the page opens; your server calls /claim. Resolve null when
   * this person has it now, or the name from the 409 ("Josh") when someone else does: the page then says "Josh is on it".
   * A throw shows a Retry toast. Leave it out and the page doesn't claim. */
  onClaim?: () => Promise<string | null>;
  /** Send's label (default "Send"), e.g. "Send 3 clips". */
  sendLabel?: string;
  /** Start with Send enabled (default true). */
  ready?: boolean;
  /** Your app's icon, drawn before the header line. */
  icon?: string;
  /** Link the minion's name to its chat (default true: the person asked is always a member of its scheme). */
  linkMinion?: boolean;
}): RequestFrame;

/**
 * Your requests list: div.cui-request-list with a ul.cui-request-rows of links to each request's page (`open`), or the
 * empty state "Nothing asked of you right now. When a minion needs something from <app>, it shows up here." `last`
 * adds a line under it ("Last: game clips for #1046, sent 4:12 PM PST"). `onOpen(r, event)` takes a row's click
 * (call event.preventDefault() for a route of your own).
 */
export function requestList(opts: { requests: Request[]; app: string; onOpen?: (request: Request, event: MouseEvent) => void; last?: string }): HTMLElement;
