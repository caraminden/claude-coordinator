// Imported by the tool server, which is pinned for each turn with src/'s flat files only (src/turn-launch.ts): nothing from ../public here.

/** What a high-risk change is, as its self-review names it (hand_off_land's risk_kind); a string: it always asks, as that. */
export const RISK_KINDS: Record<string, string | null> = {
  data: 'it deletes or moves saved data',
  ship: 'it changes the ship, deploy or restart code',
  signin: 'it changes sign-in',
  access: 'it changes who can see what, or whose login a turn runs on',
  guards: 'it changes the tripwire or the push guards',
  other: null,
};
