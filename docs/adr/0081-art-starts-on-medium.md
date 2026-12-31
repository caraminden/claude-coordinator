# 0081: Art starts on Opus 5.6 medium, high when a piece keeps failing its critic

Status: accepted, 2026-12-30. Minion #3197. Replaces the art part of [ADR 0055](0055-opus-medium-default-fable-by-hand.md)
("Medium, except risky work") and of [ADR 0068](0068-medium-trial-on-half-the-hardest-work.md) ("stays high every day");
the rest of both stands.

## Their words

- The Overlord's card, 2026-12-30: "Should new art minions in every scheme start on medium effort instead of high?"
- Cara picked "Every scheme": "All new art minions start on medium and go up to high when a piece keeps failing its critic."

## Evidence

TWIReader #130 had two character movements drawn in code at both efforts, judged blind. High was slightly ahead on one,
medium clearly ahead on the other, in the same time. Not tested: game sprites, 3D, image-model art. Cara picked this over
"TWIReader only" and "Test other art first", knowing that.

## Decision

- Art is in the model table's Opus 5.6 medium row, and a new `art` minion defaults to it (`public/model-table.js`). Its
  step is high, when a piece keeps failing its critic. The art minion asks its Taskmaster for it after a piece fails its
  second critic round (`citadel:critique`, step 5): the table alone reaches only the Taskmaster.
- Running minions, schedules and saved scheme defaults are left alone, as in ADR 0055. No new trial.

## Switching back

In `public/model-table.js`, move `art` back to the high row (and the hard-work trial's list of what stays high), and put
`BY_TYPE.art` back to high.
