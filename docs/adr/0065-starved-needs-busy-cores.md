# 0065: CPU pressure counts as starved only while the cores are busy

Status: accepted, 2026-12-26. Minion #2988.

Asked "Start a fix for Citadel thinking the computer is overloaded when it mostly isn't?", Cara picked, 2026-12-26: "Start
the fix". The number and the reading below are the minion's pick, which that card left open.

## Decision

- The box is starved of CPU when "some avg60" is at 50 % **and** the 1-minute load is at three quarters of the box's cores or
  more (12 of 16). Below that most cores are idle. The 50 % line itself is unchanged, and so is memory's 20 %.
- One rule, `cpuStarved` in `src/pressure.ts`, for every reader: background passes and held starts, the restart hold
  (`tools/deploy.sh`), heavy jobs (`tools/citadel-heavy`), the worker pool, the test-file limit, the CI and Status pages. The
  two scripts and `tools/test-gate.ts` write it out, and `test/pressure.test.ts` holds them to it.
- A load that can't be read leaves pressure alone to decide, as before.

## Why

Pressure also counts tasks held back by their own cgroup's CPU cap. On 2026-12-26 the box read 91 % with 63 % of its CPU time
idle: one container capped at 1 CPU was 90 % pressed on its own while using exactly 1.00 cores. A 4-loop test capped to 1 CPU
read 25 to 30 % in its own cgroup; the same loops without a cap, 1 to 9 %.

Load rather than idle time from `/proc/stat`: it covers the same minute, needs no earlier reading to compare with, a held-back
task isn't in it, and the host samples already store it.

## Numbers

The 7 days to 2026-12-26 had 198 samples at 50 % or more. 103 stay starved and 95 don't. None of the 95 used more than 7.7 of
the 16 cores over its 5 minutes, and all 76 that used 12 or more stay. The other 27 kept are short bursts or idle boxes with
a high load: still held for nothing, at most as long as before.

## Left as they are

The two "is perigee quiet" checks, stricter than starved and with their own lines: `quiet` in `tools/land/ci.sh` (20 %) and
the CI fallback runner's `quietPct` (30 %). Other machines report pressure without their load, so theirs decides alone.
