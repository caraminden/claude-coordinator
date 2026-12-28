# 0067: Over 50 lines written after the review need a new reader

Status: accepted, 2026-12-27. Minion #2999.

Cara, 2026-12-27: "we should use new agents with different context to judge a minions work". Shown the option "Over about
50 changed lines after the review, a new agent reads just those changes, and the server checks that before shipping", she
answered: "We should do this not just for code, for all kinds of work, right?" The Taskmaster read that as a yes to this;
work that isn't code is a minion of its own.

## Decision

- The review gate (`src/review-gate.ts`) refuses a hand-off when more than 50 lines changed since the last review that came
  back began to read. One new `citadel:reviewer` reads only those lines, in a two-review repo too. What changes after that
  re-read is counted from the re-read, so small fixes of its findings ship.
- Nothing about a review is newly stored. The events say when the reviewer first read something, the branch's reflog says
  which commit that was, and `git merge-tree` brings that commit onto the base the branch has now, so a rebase, a merge of
  main or a squash counts nothing. In a file whose rebase conflicted only lines that neither side had count.
- Tests count: about 45% of the lines in the replay below, and a fix that loosens a test is what a second reader is for.
  Lockfiles and files marked `linguist-generated` don't: nobody writes them. This repo marks none, so its own snapshots
  and baselines count; they were 1% of the lines in the replay.
- A build's own ship counts what its feeders merged after the whole-build review: each had a reviewer, but none read it with
  the rest. So a build's retro and the end of its claims file now come before that review (`src/prompts.ts`).
- The gate knows that a new reviewer came back, not what its brief told it to read, as with the first review.
- A reviewer resumed after its report isn't a new reader. A person's go doesn't stand in for the re-read, except on a Codex
  or Gemini turn whose review can't run, as for the first one.
- A review that began before the first hand-off after this went live isn't compared, and a ship already in line isn't checked
  again. Where git can't say what the review read (no reflog), the ship goes as before.
- A re-read's Grunt description starts "Re-read" and the ship says `Re-reads: <n>`, apart from `Reviews: <n>` (0064).

## Numbers

Replayed over the 213 Citadel ships of 2026-12-20 to 27, 201 could be measured: 50 changed nothing after the review, 106
changed 1 to 50 lines, 45 (22%) more than 50, 14 of those more than 100. Without tests it would be 20. At about $0.35 a
light review that is about $16 a week and a minute or two on one ship in five. None of the 45 looked at counted main's
lines; one had its work reviewed before it was committed, which the gate can't see, so its author is told to commit first.

## Reverse it when

The re-reads of a month find next to nothing worth fixing: raise `LATE_LINES`, or leave tests out first.
