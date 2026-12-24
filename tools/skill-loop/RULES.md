# Rules, fixed before any candidate is made

Written 2026-12-23 for the pilot (#2928), and rewritten the same evening, still with no candidate made, when Cara
changed the aim: "lets focus more on optimizing for quality than cost/time. All are important, but quality is the most
important thing to optimize". A round may set stricter ones; none may loosen these after its first candidate exists.
`decide` in `stats.ts` applies them, so a report's verdict is the code's, not a reader's.

## Versions

- `orig-a` and `orig-b`: the unchanged skill, run twice as two separate sets.
- `looped`: an improved copy. It starts from what `orig-a`'s training runs missed or did badly, and changes what would
  have prevented that. Adding a step is fine. A step is cut only where that costs no quality.
- `one-shot` (this pilot only; Cara: "see how much 5.6 can improve our skills"): a fresh Opus 5.6 Grunt gets the original skill
  and "improve this for quality", with no cases, transcripts or findings. Its text is frozen before any held-out run is
  scored, and it runs on the held-out cases only.

## Which cases

- **Training cases** (`"held": false`): the only ones whose transcripts may be read to improve the skill. `run.ts waste`
  refuses the rest.
- **Held-out cases** (`"held": true`): nobody opens a run of one before the verdict. Only they decide it. Training
  numbers are reported beside them: a copy that wins in training and not here was fitted to its cases.
- **Screening:** a case the unchanged skill always aces can show no gain. One run of the unchanged skill per case, kept
  as `screen` and counted in no table, says which cases have room. Only its printed line (checks passed, judge, cost) is
  read for a held-out case. Cases are swapped or change sides only before the first candidate. A few aced ones stay, to
  catch a step backwards.

## What a run scores

Each case has hidden checks the run never sees. A `fix:` check is red before the real fix and green with it: the
reported fault, or a related place the real fix, a later review or a later bug showed it also had to cover. A `keep:`
check is green both before and with it: behaviour a careless fix would break. A run's **quality** is the share of its
checks that pass, or 0 when it breaks a test that passed before the fix and still passes with the real one. Each case
weighs the same.

A run that hits its budget or time cap is scored on the tree it left. A run lost to a usage limit, a login or a crash of
the harness is no result: it is run again.

The pilot's set is closed: 6 training and 12 held-out cases. The last three held-out ones (folder-away, schedule-login,
keep-line) were added for room without a screen, so they stay however the unchanged skill does on them.

## Checks that fail a right fix

Added 2026-12-24, after `orig-a` had run everywhere and the drafts had run on the training cases, and before any
candidate ran on a held-out case. Two training checks had failed right fixes that were built another way than the real
one, so every held-out case's checks were read against one rule: a check looks at what a person would see, not at how a
fix is built. An old test that feeds the code something the app never makes is listed as `unfair` and doesn't count.
Only the checks and the app's code were read for this, no held-out run.

- `schedule-login` read a schedule's `created_by`; it now lets the schedule start and looks at whose run it is.
- `review-gate` (training) kept an old test whose hand-typed rows carry a field the app drops; that test is out.

The same night a review found that the safety guard refused harmless commands (any with `//` or a lone `/`), about two
calls a run in every version alike. The held-out round had 6 finished runs (3 of
`orig-b`, 3 of the candidates; 5 passed everything). It was stopped, the guard's reach put right, and the whole held-out
round, `orig-a` included, run from the start, all four versions side by side. The training runs stay as they were made,
all under the same fault.

Once every run is in, a run whose checks and judge disagree is read once more with its version hidden. If the check
broke this rule, it is fixed and every run of that case, of every version, is scored again. The report lists each one.

### What that read found, after all 144 held-out runs were in

20 runs were listed: the checks failed and the judge gave 7 or more, an old test broke, or the checks passed and the judge
gave 5 or less. In 17 the judge's own words named the same fault as the check, or a fault no check looks at. Three were
read by a Grunt that wasn't told the version, and all three were the check's fault:

- `merged-retry`: a note was typed in a form the app never writes. The text is the app's now.
- `keep-line`: an old test wants a message hidden by an event of its own; a fix that sends it hidden shows people the
  same. That test is out (`unfair`).
- `folder-away`: a run failed everything once and passes every time since. A boot had timed out on the busy box, so a red
  now counts only when it is red twice.

Every held-out run of every version was then scored again. The report gives the verdict before and after.

## The verdict, on the held-out cases

The gap in quality between `orig-a` and `orig-b` is the noise. Checked in this order:

1. **Worse**, whatever it saves, if any one holds: its quality is below both original sets by more than the noise; more
   of its runs broke an old test than in either original set; the blind judge's mean is below the lower original set by
   more than the gap between the two sets, or by more than 0.5 of 10 when that gap is smaller.
2. **Better**, even when it costs more, if its quality is above both original sets by more than the noise and a
   permutation test (runs shuffled between versions inside each case, against both original sets together) gives p of
   0.05 or less. The report says how much more it costs a run and a week.
3. **As good and cheaper**, if its quality is no lower than the lower original set's and its mean cost is below both sets
   with p of 0.05 or less. Calls and minutes are reported and never decide.
4. **Can't tell**, otherwise. The report gives the smallest rise in quality this many runs would have called better 8
   times in 10, so "can't tell" has a size.

A judge that prefers a version makes it neither better nor as good. The looped copy counts as adding something over the
one-shot copy by the same two tests as in rule 2: beyond the noise, and p of 0.05 or less.

The permutation test speaks for these cases. That the gain holds on other bugs rests on the cases being different from
each other, which is why a new case is worth more than another run of an old one.
