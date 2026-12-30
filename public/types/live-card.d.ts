// What the server tells a page about what went live (src/gone-live.ts answers it, public/live-card.js draws it). Types only,
// in a file of their own: the front end's type check would otherwise read the whole server through them.

export interface LiveWords {
  words: string;
  steps: string[];
  page: { label: string; href: string | null } | null;
}
export interface LiveItem {
  ticket: number;
  number: number | null;
  title: string;
  open: boolean;
  /** When its newest deployment here went live. */
  at: number;
  /** Where, when it isn't the scheme's only or own server: "Android app". */
  on: string[];
  /** Its ships' words, oldest first; none: behind the scenes. */
  said: LiveWords[];
  /** The newest ship's words row, which a press is kept with. */
  words: number | null;
  mark: { is: 'works' | 'off'; text: string; to: { ticket: number; number: number | null; fresh: boolean } | null } | null;
}
export interface LiveFailure {
  id: number;
  at: number;
  name: string | null;
  numbers: { ticket: number; number: number | null }[];
  back: boolean;
  fixed: number | null;
}
export interface LiveCard {
  on: boolean;
  /** The Taskmaster's chat it sits in: their own, or a scheme's shared one; null in the Overlord's. */
  chat: number | null;
  /** The newest row this answer counts: what Got it clears up to. */
  top: number;
  n: number;
  /** Deployments after `top`, for an open card. */
  more: number;
  since: number | null;
  items: LiveItem[];
  failures: LiveFailure[];
  clears: { id: number; n: number; failed: number; at: number }[];
}
