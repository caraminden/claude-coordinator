# Handoff: the attention strip on top of Settings → Machines

## Goal
The Machines page opens with the attention strip: only items whose fix is on this page (a pause that holds work, a
role that blocks queued work, a worker that can't run turns). A failure that blocks nothing stays on its card.

## Their words
- Cara, 2026-11-28: "pull out the most important pieces of actionable information ... and keep the rest minimized with summaries"
- **Pick (Cara, 2026-11-28, #2344's choices page):** "B · A strip on top of every page: Picked".

## Done when
- Settings → Machines shows the strip above the machine cards: items from `/api/attention` whose `pages` include machines, with their buttons (Resume, Resume <scheme> only, Set up again, Sign in).
- Resume's item says what else it lets back on ("also lets Theory of Crafting back onto that PC") with a "Resume <scheme> only" choice.
- GPU jobs "set up failed" with no GPU job queued makes no item (it stays on its card).
- Nothing needs you here: the calm card, slim. Shots at 1440 and 390.

## Already shipped on this (checked 2026-11-28)
- #2341: `demand(machine) → { asked, blocks }` in src/machines.ts, and role cards grey or amber unless work waits.
- The items read (first handoff) and the strip part (second handoff): this starts after the strip on Releases is live.

## Leave alone
- public/machine-card.js and the runner pool code while Plot 11 (#2333) is open; #2342 (pause holds standing runners) is sealed on it. The strip sits in public/settings-machines.js above the list.

## Ruled out or tried
- Nothing yet beyond the pick.

## Read first
- shared/project/mockups/readouts-what-matters/readouts-what-matters.html, board B's Machines tab.
- public/settings-machines.js (`machinesPage`), public/machine-role-cards.js (`standing`, Pause/Resume), public/look.js (the strip part from the second handoff).

## Model and effort
Sonnet 5.5 medium: known shape, reusing the strip part on one page.
Expected cost: ~$10

Fourth of four. Can run beside the CI and Status piece. Ships straight to main.
