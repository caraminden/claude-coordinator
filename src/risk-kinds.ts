// Imported by the tool server, which is pinned for each turn with src/'s flat files only (src/turn-launch.ts): nothing from ../public here.

/** What a high-risk change is, as its self-review names it (hand_off_land's risk_kind); a string: it always asks, as that. What Undo or a kept copy restores, what a person presses for themselves and a check that only gets stricter are `other` (ADR 0062). */
export const RISK_KINDS: Record<string, string | null> = {
  data: 'it deletes or overwrites saved data for good with nobody pressing it',
  ship: 'it changes the ship, deploy or restart code',
  signin: 'it changes sign-in',
  access: 'it changes who can see what, or whose login a turn runs on',
  guards: 'it loosens a safety check (the tripwire, the push guards or one of the scheme\'s own)',
  other: null,
};
