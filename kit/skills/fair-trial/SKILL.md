---
name: fair-trial
description: >
  Find out by scored runs whether one model, prompt, reviewer, setting or measure beats another, or is
  as good for less, and stop a trial that can't answer before it is paid for. Use for "is A better than
  B", "is the cheap one good enough", "did the new prompt help", and before building a case set. Not for
  a rerun a ship check asks for, kept app chats (citadel:replay), products compared from reading
  (citadel:research), one skill's wording (citadel:writing-for-agents), or picks made by eye or ear.
---

# Fair trial

Runs both versions on the same cases and scores them, by rules written first. Steps 1 to 3 are
**gates**: each is cheap and can end the trial, and ending there is a result to report. A tool with
its own README (a benchmark, a loop) adds its details to these steps.

Name the question first, since the gates ask different things of each:

| Question | Gate 1 | The gap gates 2 and 3 work with |
|---|---|---|
| **Is the change better?** | As written | The gain that matters |
| **Is it as good for less?** (a cheaper model, one review in place of two) | Only its first line: there are no failures to fix | The most loss people would accept. Gate 3 asks that it is larger than the swing, on cases hard enough that a weaker version would fail some; nothing has to be left to win |
| **Which of these?** (nothing runs today) | Only its first line | The gap that would decide it; the cheapest one stands in for today's version |

## 1. Gate: is it the cause?

- Read what past runs already show. Kept results scored again may answer the question for nothing.
- Take real failures, 20 or more when there are that many, and sort each by cause: the thing you would
  change, something else (bad input, a missing fact, a rule that was clear and missed anyway), or a wrong label.
  Set aside those a later edit has already fixed.

*Go on when* the thing you would change leads the count. Otherwise stop, and report the causes and
the fix they point to. Two trials that skipped this cost about $290, their tool included, and
changed nothing; the sort, done afterwards, cost $6 and showed why.

## 2. Gate: the rules file

Write `RULES.md` and commit it, or keep it dated beside the results, before any scored run:

- **Under test:** both versions, and the one thing that differs. Two changes at once (a prompt and a
  model) need a third arm, or two trials.
- **Cases:** where they came from and how they were picked. Cases the change was written from may run,
  but stay out of the verdict. Include clean cases, where raising a problem would be wrong (a sound
  change, a true claim): they count false alarms.
- **Verdict:** the one number that decides, and its values for **better**, **worse** and **can't tell**.
  Say why a gap that size matters to people, and how often luck alone would give it. Beside it, the
  most extra false alarms "better" may carry.
- **Cost:** the price of the whole trial, with finding cases, judging and checks (a third to nearly as
  much again as the runs), and the figure at which you stop and ask. A trial priced past $50, or past
  what its brief allows, goes on a card before the first paid run.

*Go on when* someone else could reach the verdict from the file and the scores alone. From the first
scored run the rules are frozen. The case list alone may still grow, in gate 3. A rule that turns out
wrong is reported beside the result, and a new rule needs new cases.

## 3. Gate: is there room?

Run two or three cases first and look only at their cost and time. Then run today's version alone on
all of them, twice. An old score doesn't count: the version, the model or the cases have moved since.
The two runs show what is left to win and how far the score swings by itself.

*Go on when* the verdict's "better" fits inside what is left to win and is larger than the swing.
Otherwise add harder cases, and clean ones to match, chosen without looking at the new version, and run
this gate again; or stop. A run that picked a case for failing never scores it: some pass the next
time by luck alone, and today's version would look worse than it is. Few cases can only show a big gain.

## 4. Run

- Every side gets the same cases, brief, tools, limits and number of runs. Record the versions of
  everything.
- Read which model answered from each run's own output; the flag you passed doesn't prove it.
- Keep the answers and the other side's results out of a run's reach.

## 5. Judge blind

- Code scores what code can. Otherwise the judge sees neither which version it reads nor which you
  expect to win, in shuffled order.
- Where the versions differ, or a call is close, judge every side twice more and take the
  majority: a judge's wobble looks just like a difference.
- Test a judge of findings with a few false ones mixed in.

## 6. Report

Give the verdict in the rules file's words, then price beside quality for each version, what the trial
can't show, and the smallest gain it could have shown. "Can't tell" keeps today's version, and doesn't
mean the two are equal. Whether to adopt the winner is a person's: ask with a card, unless they
already said to switch on this result.

Keep the trial so the next one can start from it: the rules file, the cases with their right answers,
every raw answer and judge's mark, and the commands that ran it, in the scheme's shared folder beside
the report (or in the repo, when it will be run again). People's private words stay where they were;
keep a pointer to them.
