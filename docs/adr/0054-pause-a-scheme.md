# 0054: Pausing a scheme for everyone

Date: 2026-12-21. Minion #2803.

## Their words

- Cara, 2026-12-21, on the backlog page: "One Pause/Resume switch per scheme that holds its schedules, kit syncs and cards,
  with a catch-up on resume".
- Alex, 2026-12-03, in Genesis Tree: "I don't want any updates or work to run in this scheme until I say so. Please clear all
  notifications."
- Cara's picks on #2803's card, 2026-12-21:
  - minions in the middle of a turn: "Let them finish";
  - news that arrives meanwhile: "Hold for the catch-up";
  - someone writes to a paused scheme: "It answers, stays paused";
  - whether a pause can end by itself: "Optional end date".

## Decision

- The pause is one settings row each automatic start checks. It never flips a schedule or a minion, so Resume can't wake one
  that was paused or sealed before.
- Only a person's own words or click start a turn in a paused scheme. The rest moves to the queue's `paused` part until Resume.
- Missed runs don't pile up: a repeating schedule waits for its next time, one-offs start five minutes apart, and run triggers
  start one an hour for a day.
- An end date ends the pause at 8 AM Pacific that day, with the same catch-up, whether or not anyone is there.

## Limits

- Ships already handed off and chats inside apps carry on.
- Pending tool approvals and mentions are not listed in the catch-up.
