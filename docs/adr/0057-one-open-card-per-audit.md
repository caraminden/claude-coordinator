# 0057: One open card per audit

Status: accepted, 2026-12-22. Minion #2842, from the big review #2781 (F2 on its choices page).

## Their words

- Cara, 2026-12-22: "the main issue I hit today was things like stacked audits that I was worried could have conflicting
  info and needed consolidation".
- Cara, 2026-12-22, on that page: "start on everything except F1".

An audit's slot started a new minion whether or not anyone had answered the last one's card, so two runs could ask about
the same code with findings that disagreed.

## Decision

- A due slot (calendar or trigger) starts nothing while any earlier run of that schedule has an open card. It makes no
  minion and no model call. The next slot after the answer runs, looking back to the last run that happened.
- The Schedules page and the waiting minion's chat say so once a slot was held, with **Run anyway**, which counts for
  one slot.
- Each schedule has a switch, "Run even while its last card waits" (`schedules.over_card`). Standard audits start with
  it off, people's own schedules with it on; an unset switch is read that way, so no existing row was changed.
- A run that starts over open cards gets them named in its brief, re-checks each finding against main, and puts what
  holds on its own one card. The newer check wins where two disagree, and the card says what it dropped.
- Posting that card closes the ones the brief named (`schedule_runs.takes`) as "Replaced by #N". Nothing else closes
  them: a run that dies, or posts no card, leaves them open. Only findings
  cards (a plain question, a choices page, a plan) replace or are replaced: a ship go, a secret or a job's go holds
  the slot too, but closes only its own way. A memory tidy did as well until
  [0061](0061-small-memory-tidies-apply-by-themselves.md): it no longer holds the slot, and the next tidy replaces it.

## Limits

- Two different audits that overlap still each post their own card.
- The scheme's pause comes first, then the quiet and activity gates, then this wait. Run anyway passes the wait and the
  minion-count gate, which a held run had already earned.
- A question the run asks halfway closes the old cards too. Its brief says to post one only once it is whole.
