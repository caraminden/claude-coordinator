# 0073: Whether the cores are busy is measured, not read from the load

Status: accepted, 2026-12-29. Minion #3093. Changes 0065's second condition.

Asked whether to start a second fix for the overloaded-box check, Cara picked, 2026-12-29: "Start the fix". The window is the
minion's pick.

## Decision

- The box is starved of CPU when "some avg60" is at 50 % **and** at least three quarters of the cores are in use, from
  `/proc/stat`'s counters between two looks 5 to 60 s apart. Waiting for the disk counts as not in use. The 50 %, 20 % and three
  quarters lines, and the 10 minute cap on a restart's hold, are unchanged.
- One rule, `coresLook` and `cpuStarved` in `src/pressure.ts`. `look_cores` in `tools/deploy.sh` and `tools/citadel-heavy` and
  `lookCores` in `tools/test-gate.ts` write it out; `test/pressure.test.ts` runs all four on the same cases.
- The server looks every 10 s. A queued restart looks each time round its wait; a heavy job that meets high pressure takes 5 s
  to measure; test files share their last look in a file. Not measured yet, or unreadable: pressure alone decides, as before.
- The Status and Workers pages judge stored samples by the busy time already in `cpu_ledger`, an average since the sample before.
- A restart's report gives every stretch it was held, added up.

## Why

The load counts tasks, not cores: every 5 s the kernel takes one count of the tasks running, queued or stuck on the disk, and
folds it into a slowly fading average. On 2026-12-29, second by second on perigee:

- One count found 199 tasks and moved the load from 21 to 36 by itself. It then takes about a minute to fall by two thirds.
- With 0.5 of 16 cores in use, one count still found 23.
- Over 262 s the load was at 12 or more for 188 s. In 72 of those, the minute's average was under 12 cores in use.
- Forty busy loops held to one core added nothing to it, so capped containers raise the pressure (0065) but not the load.

So a container held to its cap kept the pressure at 96 %, unrelated bursts kept the load up, and the two together read as a full
box: 96 %, load 62, 6.5 of 16 cores in use over the 5 minutes to 11:00 AM PST. What ran in that very minute isn't known: only
5-minute samples were kept, so its last minute may have been busy.

On the same recording, windows of 5 s and longer never called the cores free in a minute that was busy; 1 and 2 s ones did.
