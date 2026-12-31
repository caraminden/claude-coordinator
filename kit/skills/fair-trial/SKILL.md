---
name: fair-trial
description: >
  Fair trial: find out by scored runs whether one model, prompt, reviewer, setting or measure beats
  another, and stop a trial that can't answer before it is paid for. Use for "is A better than B",
  "would Opus catch more", "did the new prompt help", "benchmark these", and before building a case
  set for one. Not for products compared from reading (citadel:research), testing one skill's
  wording (citadel:writing-for-agents), rerunning kept app chats (citadel:replay), or picks a person
  makes by eye or ear.
---

# Fair trial

Runs both versions on the same cases and scores them, by rules written first. Steps 1 to 3 are
**gates**: each is cheap and can end the trial, and ending there is a result to report. A tool with
its own README (a benchmark, a loop) adds its details to these steps.

## 1. Gate: is it the cause?

- Read what past runs already show. Kept results scored again may answer the question for nothing.
- Take real failures, 20 or more when there are that many, and sort each by cause: the thing you would
  change, something else (bad input, a missing fact, a rule that was clear and missed anyway), or a wrong label.

*Go on when* the thing you would change leads the count. Otherwise stop, and report the causes and
the fix they point to. Two trials that skipped this cost about $290, their tool included, and
changed nothing; the sort, done afterwards, cost $6 and showed why.

## 2. Gate: the rules file

Write `RULES.md` and commit it, or keep it dated beside the results, before any scored run:

- **Under test:** both versions, and the one thing that differs. Two changes at once (a prompt and a
  model) need a third arm, or two trials.
- **Cases:** where they came from and how they were picked. Cases the change was written from may run,
  but stay out of the verdict. Include clean cases, where the right answer is to find nothing or
  change nothing: they count false alarms.
- **Verdict:** the one number that decides, and its values for **better**, **worse** and **can't tell**.
  Say why a gap that size matters to people, and how often luck alone would give it.
- **Cost:** the price of the whole trial, with finding cases, judging and checks (a third to
  nearly as much again as the runs), and the figure at which you stop and ask.

*Go on when* someone else could reach the verdict from the file and the scores alone. From the first
scored run it doesn't move, but for cases gate 3 adds before the new version has run. A rule that turns
out wrong is reported beside the result, and a new rule needs new cases.

## 3. Gate: is there room?

Run today's version alone, twice. An old score doesn't count: the version, the model or the cases have
moved since. The two runs show what is left to win and how far the score swings by itself.

*Go on when* the verdict's "better" fits inside what is left to win and is larger than the swing.
Otherwise add cases today's version gets wrong, chosen without looking at the new version, and run this
gate again; or stop. Few cases can only show a big gain.

## 4. Run

- Both sides get the same cases, brief, tools and limits. Record the versions of everything.
- Run two or three cases first and look only at their cost and time.
- Read which model answered from each run's own output; the flag you passed doesn't prove it.
- Keep the answers and the other side's results out of a run's reach.

## 5. Judge blind

- Code scores what code can. Otherwise the judge sees neither which version it reads nor which you
  expect to win, in shuffled order.
- Where the two versions differ, or a call is close, judge both sides twice more and take the
  majority: a judge's wobble looks just like a difference.
- Test a judge of findings with a few false ones mixed in.

## 6. Report

Give the verdict in the rules file's words, then price beside quality for each version, what the trial can't
show, and the smallest gain it could have shown. "Can't tell" keeps today's version, and doesn't
mean the two are equal. Whether to adopt the winner is a person's: ask with a card, unless they already
said to switch on this result.
