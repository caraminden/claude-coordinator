# 0078: A small-bug fix fixes the related real bugs it finds, in the same minion

Status: accepted, 2026-12-29. Minion #3136. Replaces #3054's "at a count of 0, name it and send no handoff".

Cara, 2026-12-29: "as long as they are real bugs we should fix them right? is it just that there is overhead to having
several small minions instead of one larger one?"

## Decision

A real bug with the same cause, or in the code the fix already changes, is fixed in that minion with its own red test,
whether or not anyone has hit it, unless the brief rules it out. A handoff is only for one that can't be fixed there.
The wording is in `citadel:briefing`, "Writing a handoff", and the small-bugs line in `src/prompts.ts`.

## Ruled out

Dropping bugs nobody has hit: real bugs still get fixed. Turning off the stop hook's proposal check: its two false
refusals were a pattern to fix.

## Reverse it when

These fixes grow well past their first size, or bugs still arrive as chains of minions.
