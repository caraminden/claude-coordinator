# Small memory tidies apply by themselves

Status: accepted, 2026-12-22 (#2891). Reverses part of [0033](0033-memory-tidy-approved-on-the-card.md).

Cara, 2026-12-22: "Instead of requiring manual approval on all memory curation I think we should set a threshold such
that small changes are able to go ahead automatically". Asked when a tidy should still ask, she picked "Only above 3":
"Up to 3 deletes and 3 big cuts in one tidy go ahead by themselves. Above that, only the deletes and big cuts wait on a
card. 28 of the last 37 tidies would have needed no card."

This partly reverses Josh (2026-11-19, a member approves each tidy). Cara's "Include deletes" (2026-11-24) still holds
for what a card covers.

- **The limit.** A big cut is an edit whose new text is under half the length of the old. With over 3 deletes or over 3
  big cuts, all the tidy's deletes and big cuts wait on one card; edits, new notes, index lines and moves apply at once
  in every tidy. A flag changes nothing and never makes a card. The server decides from the stored changes
  (`splitTidy` in `src/memory-curator.ts`) and counts everything one run applied by itself, so a tidy sent in pieces has
  the same limit.
- **Two rows, not a half-applied one.** The part that applied and the part that waits are separate `memory_proposals`
  rows, so each has its own Put back for 30 days and a replaced card leaves the applied part's alone. The applied row is
  recorded as decided by Citadel, not a person, with its old notes stored before the first write.
- **Changed since the run began is skipped.** No person sees the diff before a small tidy applies, so a note edited
  after the run's minion was made is skipped, not only one edited after it proposed (#2891's pick, not asked for).
- **No delete without its merge.** When an edit or new note is skipped or fails, the tidy's deletes, and whatever would
  have waited on a card, are held back for the run to send again: a delete may be of the note merged into it (#2891's
  pick, from its review). This covers what applies by itself; a card's approval still applies all it can, as before. A
  full MEMORY.md is no such failure: the note is written, and its index line goes in after the deletes made room,
  or waits on the card with them.
- **A waiting card no longer holds the next weekly run.** The new tidy replaces the old card. This
  narrows [0057](0057-one-open-card-per-audit.md), where a memory tidy held the slot.
- **Tidies saved before this** were not applied at the deploy: they stay answerable until their scheme's next run
  replaces them.

Ruled out: a limit on the total number of changes (most are index lines and moves: 451 across 37 tidies, against 86
deletes and 20 big cuts), asking about every delete or big cut (only 7 of 37 would skip the card), and never asking.
